//! Coordinate process creation with executable publication and, on Apple systems, with itself.
//! A Unix fork must not inherit a writable descriptor for a soon-to-be-published executable:
//! CLOEXEC only closes it at exec; closing the parent's copy does not close a child's copy.
//! Apple also has no pipe2, so std and os_pipe create a pipe first and set CLOEXEC afterwards. A
//! process created in between keeps both ends, and the pipe's reader sees no EOF until it exits.

// A launcher can wait for the main thread, where another process may be created. It therefore never
// waits for a queued writer or a creation, and while one is active a creation passes the queue too.
// Otherwise a queued writer goes before later creations, so a stream of them cannot starve it.
#[cfg(unix)]
static EXECUTABLE_IO: Gate = Gate::new(cfg!(target_vendor = "apple"));

#[cfg(unix)]
#[derive(Clone, Copy)]
enum Use {
    Write,
    Create,
    Launch,
}

#[cfg(unix)]
struct Gate {
    access: std::sync::Mutex<Access>,
    changed: std::sync::Condvar,
    exclusive_creation: bool,
}

#[cfg(unix)]
struct Access {
    writing: bool,
    /// Waiting callers, indexed by `Use`.
    queued: [usize; 3],
    /// Futures to poll again after the next change.
    wakers: Vec<std::task::Waker>,
    creators: usize,
    launchers: usize,
}

#[cfg(unix)]
struct Guard<'a> {
    gate: &'a Gate,
    usage: Use,
}

#[cfg(unix)]
impl Gate {
    const fn new(exclusive_creation: bool) -> Self {
        Self {
            access: std::sync::Mutex::new(Access {
                writing: false,
                queued: [0; 3],
                wakers: Vec::new(),
                creators: 0,
                launchers: 0,
            }),
            changed: std::sync::Condvar::new(),
            exclusive_creation,
        }
    }

    fn access(&self) -> std::sync::MutexGuard<'_, Access> {
        self.access
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn must_wait(&self, access: &Access, usage: Use) -> bool {
        access.writing
            || match usage {
                Use::Write => access.creators + access.launchers != 0,
                Use::Create => {
                    (self.exclusive_creation && access.creators != 0)
                        || (access.queued[Use::Write as usize] != 0 && access.launchers == 0)
                }
                Use::Launch => false,
            }
    }

    fn acquire(&self, usage: Use) -> Guard<'_> {
        let mut access = self.access();
        access.queued[usage as usize] += 1;
        let mut access = self
            .changed
            .wait_while(access, |access| self.must_wait(access, usage))
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        access.queued[usage as usize] -= 1;
        self.enter(access, usage)
    }

    /// `acquire` for a future: ask for a later poll instead of blocking the thread that polls it.
    fn poll_acquire(
        &self,
        usage: Use,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Guard<'_>> {
        let mut access = self.access();
        if self.must_wait(&access, usage) {
            if !access.wakers.iter().any(|w| w.will_wake(cx.waker())) {
                access.wakers.push(cx.waker().clone());
            }
            return std::task::Poll::Pending;
        }
        std::task::Poll::Ready(self.enter(access, usage))
    }

    fn enter(&self, mut access: std::sync::MutexGuard<'_, Access>, usage: Use) -> Guard<'_> {
        match usage {
            Use::Write => access.writing = true,
            Use::Create => access.creators += 1,
            Use::Launch => {
                access.launchers += 1;
                // Creations held back by a queued writer may pass while this launcher is active.
                self.announce(access);
            }
        }
        Guard { gate: self, usage }
    }

    fn announce(&self, mut access: std::sync::MutexGuard<'_, Access>) {
        let wakers = std::mem::take(&mut access.wakers);
        drop(access);
        self.changed.notify_all();
        wakers.into_iter().for_each(std::task::Waker::wake);
    }

    /// Run the first poll of `future` as a creation, unless `deadline` passes before it. That poll
    /// starts the child, so later ones only read its result and never wait at the gate.
    async fn create_by<F: std::future::Future>(
        &self,
        deadline: tokio::time::Instant,
        future: F,
    ) -> Result<F::Output, DeadlinePassed> {
        let mut future = std::pin::pin!(before(deadline, future));
        let mut started = false;
        let guarded = std::future::poll_fn(|cx| {
            let _guard = if started {
                None
            } else {
                Some(std::task::ready!(self.poll_acquire(Use::Create, cx)))
            };
            started = true;
            std::future::Future::poll(future.as_mut(), cx)
        });
        within(deadline, guarded).await
    }
}

#[cfg(unix)]
impl Drop for Guard<'_> {
    fn drop(&mut self) {
        let mut access = self.gate.access();
        match self.usage {
            Use::Write => access.writing = false,
            Use::Create => access.creators -= 1,
            Use::Launch => access.launchers -= 1,
        }
        self.gate.announce(access);
    }
}

#[cfg(unix)]
pub(crate) fn executable_write() -> impl Drop {
    EXECUTABLE_IO.acquire(Use::Write)
}

/// Cover process creation through exec, never the wait for the child's exit or for another thread:
/// on Apple systems every other creation waits for this one.
/// Never nest it, request an executable writer inside it, or call it from a writer/pre_exec hook.
pub(crate) fn with_spawn<T>(spawn: impl FnOnce() -> T) -> T {
    #[cfg(unix)]
    let _guard = EXECUTABLE_IO.acquire(Use::Create);
    spawn()
}

/// Cover a library call that creates a process and also waits, for its child or the main thread.
/// It excludes executable writers only, so its own child is outside the creation exclusion.
pub(crate) fn with_launcher<T>(launch: impl FnOnce() -> T) -> T {
    #[cfg(unix)]
    let _guard = EXECUTABLE_IO.acquire(Use::Launch);
    launch()
}

#[derive(Debug, PartialEq)]
pub(crate) struct DeadlinePassed;

/// Refuse to start `future` once `deadline` has passed. A timeout alone polls its future first, so
/// one that is woken late would still create the process.
async fn before<F: std::future::Future>(
    deadline: tokio::time::Instant,
    future: F,
) -> Result<F::Output, DeadlinePassed> {
    if tokio::time::Instant::now() >= deadline {
        return Err(DeadlinePassed);
    }
    Ok(future.await)
}

async fn within<T>(
    deadline: tokio::time::Instant,
    future: impl std::future::Future<Output = Result<T, DeadlinePassed>>,
) -> Result<T, DeadlinePassed> {
    tokio::time::timeout_at(deadline, future)
        .await
        .unwrap_or(Err(DeadlinePassed))
}

/// Create a process from a future and await its result, both under `deadline`.
///
/// `future` must start its child synchronously in its first poll, before its first `.await` that can
/// be pending. The pinned shell plugin's `output()` does. Only that poll holds the creation guard; a
/// child started later would be unguarded. The guard is never held across an await, and a busy gate
/// cannot delay the result of a child that is already running.
/// Until the first poll a busy gate leaves the future pending, so `deadline` ends that wait too, and
/// nothing is created once it has passed. The spawn call itself is synchronous and cannot be interrupted.
pub(crate) async fn with_spawn_by<F: std::future::Future>(
    deadline: tokio::time::Instant,
    future: F,
) -> Result<F::Output, DeadlinePassed> {
    #[cfg(unix)]
    return EXECUTABLE_IO.create_by(deadline, future).await;
    #[cfg(not(unix))]
    within(deadline, before(deadline, future)).await
}

/// `Command::output` for fixtures, holding the guard only while the process is created.
#[cfg(all(test, unix))]
pub(crate) fn output(command: &mut std::process::Command) -> std::io::Result<std::process::Output> {
    use std::process::Stdio;
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    with_spawn(|| command.spawn())?.wait_with_output()
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::{
        future::{poll_fn, Future},
        sync::{mpsc, Arc},
        task::{Context, Poll, Waker},
        time::{Duration, Instant},
    };

    #[test]
    fn a_spawn_waits_for_the_writer_and_releases_before_child_exit() {
        let writer = executable_write();
        let (started_tx, started_rx) = mpsc::channel();
        let (spawned_tx, spawned_rx) = mpsc::channel();
        let spawner = std::thread::spawn(move || {
            started_tx.send(()).unwrap();
            let child = with_spawn(|| {
                std::process::Command::new("/bin/cat")
                    .stdin(std::process::Stdio::piped())
                    .spawn()
            });
            spawned_tx.send(child).unwrap();
        });
        started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let early = spawned_rx.recv_timeout(Duration::from_millis(100));
        drop(writer);
        let mut child = match early {
            Err(mpsc::RecvTimeoutError::Timeout) => spawned_rx
                .recv_timeout(Duration::from_secs(5))
                .unwrap()
                .unwrap(),
            Ok(Ok(mut child)) => {
                drop(child.stdin.take());
                let _ = child.wait();
                panic!("spawn overlapped an executable writer");
            }
            _ => panic!("spawn failed before the writer was released"),
        };
        spawner.join().unwrap();
        // cat is still waiting for EOF, but executable publication must already be unblocked.
        let writer = executable_write();
        assert!(child.try_wait().unwrap().is_none());
        drop(writer);
        drop(child.stdin.take());
        assert!(child.wait().unwrap().success());
    }

    #[cfg(target_vendor = "apple")]
    #[test]
    fn a_child_never_inherits_a_pipe_that_another_creation_is_still_opening() {
        use std::{io::Read, os::fd::AsRawFd};
        unsafe extern "C" {
            fn fcntl(fd: i32, command: i32, ...) -> i32;
        }
        fn set_close_on_exec(fd: &impl AsRawFd, on: i32) {
            const F_SETFD: i32 = 2;
            assert_eq!(unsafe { fcntl(fd.as_raw_fd(), F_SETFD, on) }, 0);
        }
        // A fresh process has no other user of the gate, so only this section can hold the cat back.
        const CHILD: &str = "OCX_PIPE_INHERITANCE_CHILD";
        if std::env::var_os(CHILD).is_none() {
            let result = output(
                std::process::Command::new(std::env::current_exe().unwrap())
                    .args([
                        "--exact",
                        "process_spawn::tests::a_child_never_inherits_a_pipe_that_another_creation_is_still_opening",
                        "--nocapture",
                    ])
                    .env(CHILD, "1"),
            )
            .unwrap();
            assert!(
                result.status.success(),
                "{}",
                String::from_utf8_lossy(&result.stderr)
            );
            assert!(String::from_utf8_lossy(&result.stdout).contains("1 passed"));
            return;
        }
        let (cat_tx, cat_rx) = mpsc::channel();
        let (mut reader, writer, spawner, early) = with_spawn(|| {
            // Hold open the interval std leaves between pipe() and FD_CLOEXEC.
            let (reader, writer) = std::io::pipe().unwrap();
            set_close_on_exec(&writer, 0);
            let spawner = std::thread::spawn(move || {
                let cat = with_spawn(|| {
                    std::process::Command::new("/bin/cat")
                        .stdin(std::process::Stdio::piped())
                        .spawn()
                });
                cat_tx.send(cat.unwrap()).unwrap();
            });
            // Either the other creation overlaps this one, or it is seen waiting at the gate.
            let deadline = Instant::now() + Duration::from_secs(5);
            let early = loop {
                if let Ok(cat) = cat_rx.recv_timeout(Duration::from_millis(5)) {
                    break Some(cat);
                }
                if EXECUTABLE_IO.access().queued[Use::Create as usize] != 0 {
                    break None;
                }
                assert!(
                    Instant::now() < deadline,
                    "the second creation never started"
                );
            };
            set_close_on_exec(&writer, 1);
            (reader, writer, spawner, early)
        });
        drop(writer);
        let mut cat = early.unwrap_or_else(|| cat_rx.recv_timeout(Duration::from_secs(5)).unwrap());
        spawner.join().unwrap();
        let (eof_tx, eof_rx) = mpsc::channel();
        let drain = std::thread::spawn(move || {
            eof_tx.send(reader.read(&mut [0]).unwrap()).unwrap();
        });
        let eof = eof_rx.recv_timeout(Duration::from_secs(5));
        let running = cat.try_wait().unwrap().is_none();
        drop(cat.stdin.take());
        assert!(cat.wait().unwrap().success());
        drain.join().unwrap();
        assert!(running, "cat must outlive the check");
        assert_eq!(eof, Ok(0), "a running child kept the write end open");
    }

    fn wait_until_queued(gate: &Gate, usage: Use) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while gate.access().queued[usage as usize] == 0 {
            assert!(Instant::now() < deadline, "no caller queued at the gate");
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    /// Acquire on another thread and report `name` while the guard is still held.
    fn acquire_on_thread(
        gate: &Arc<Gate>,
        usage: Use,
        name: &'static str,
        order: &mpsc::Sender<&'static str>,
    ) -> std::thread::JoinHandle<()> {
        let (gate, order) = (gate.clone(), order.clone());
        std::thread::spawn(move || {
            let _guard = gate.acquire(usage);
            order.send(name).unwrap();
        })
    }

    // The scheduling tests below use independent instances of the production gate, so unrelated
    // fixture/spawn stress cannot consume their deadlines or change their order.
    #[test]
    fn creations_exclude_each_other_only_where_a_pipe_opens_without_cloexec() {
        for exclusive in [true, false] {
            let gate = Arc::new(Gate::new(exclusive));
            let (tx, rx) = mpsc::channel();
            let first = gate.acquire(Use::Create);
            let second = acquire_on_thread(&gate, Use::Create, "second", &tx);
            if exclusive {
                wait_until_queued(&gate, Use::Create);
                assert!(rx.try_recv().is_err());
                drop(first);
                assert_eq!(rx.recv_timeout(Duration::from_secs(5)), Ok("second"));
            } else {
                assert_eq!(rx.recv_timeout(Duration::from_secs(5)), Ok("second"));
                drop(first);
            }
            second.join().unwrap();
        }
    }

    #[test]
    fn a_queued_writer_goes_before_later_creations() {
        let gate = Arc::new(Gate::new(false));
        let (tx, rx) = mpsc::channel();
        let running = gate.acquire(Use::Create);
        let writer = acquire_on_thread(&gate, Use::Write, "writer", &tx);
        wait_until_queued(&gate, Use::Write);
        let creation = acquire_on_thread(&gate, Use::Create, "creation", &tx);
        wait_until_queued(&gate, Use::Create);
        drop(running);
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)), Ok("writer"));
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)), Ok("creation"));
        writer.join().unwrap();
        creation.join().unwrap();
    }

    #[test]
    fn queued_writer_does_not_block_a_launchers_main_thread_callback() {
        for exclusive in [true, false] {
            let gate = Arc::new(Gate::new(exclusive));
            let (tx, rx) = mpsc::channel();
            let launcher = gate.acquire(Use::Launch);
            let writer = acquire_on_thread(&gate, Use::Write, "writer", &tx);
            wait_until_queued(&gate, Use::Write);
            // Model an install helper waiting for a main-thread callback that starts a process
            // or launches a URL.
            for usage in [Use::Create, Use::Launch] {
                let callback = acquire_on_thread(&gate, usage, "callback", &tx);
                assert_eq!(rx.recv_timeout(Duration::from_secs(5)), Ok("callback"));
                callback.join().unwrap();
            }
            assert!(rx.try_recv().is_err());
            drop(launcher);
            assert_eq!(rx.recv_timeout(Duration::from_secs(5)), Ok("writer"));
            writer.join().unwrap();
        }
    }

    #[test]
    fn a_launcher_admits_creations_that_a_queued_writer_held_back() {
        let gate = Arc::new(Gate::new(false));
        let (tx, rx) = mpsc::channel();
        let running = gate.acquire(Use::Create);
        let writer = acquire_on_thread(&gate, Use::Write, "writer", &tx);
        wait_until_queued(&gate, Use::Write);
        let creation = acquire_on_thread(&gate, Use::Create, "creation", &tx);
        wait_until_queued(&gate, Use::Create);
        let launcher = gate.acquire(Use::Launch);
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)), Ok("creation"));
        drop(running);
        drop(launcher);
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)), Ok("writer"));
        writer.join().unwrap();
        creation.join().unwrap();
    }

    /// Run `test` on its own thread, so a regression that blocks at a gate fails instead of hanging.
    fn bounded(test: impl FnOnce() + Send + 'static) {
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            test();
            tx.send(()).unwrap();
        });
        let finished = rx.recv_timeout(Duration::from_secs(10));
        assert_eq!(finished, Ok(()), "the test body blocked or panicked");
    }

    fn after(delay: Duration) -> tokio::time::Instant {
        tokio::time::Instant::now() + delay
    }

    #[test]
    fn async_spawn_is_guarded_on_poll_without_holding_a_lock_across_pending() {
        fn assert_send(_: &impl Send) {}
        assert_send(&with_spawn_by(
            after(Duration::ZERO),
            std::future::ready(()),
        ));
        bounded(|| {
            tauri::async_runtime::block_on(async {
                let gate = Gate::new(true);
                let mut polled = false;
                let future = gate.create_by(
                    after(Duration::from_secs(60)),
                    poll_fn(|_| {
                        // Only the poll that starts the child is a creation.
                        assert_eq!(gate.access().creators, usize::from(!polled));
                        if polled {
                            Poll::Ready(42)
                        } else {
                            polled = true;
                            Poll::Pending
                        }
                    }),
                );
                let mut future = std::pin::pin!(future);
                let mut cx = Context::from_waker(Waker::noop());
                assert_eq!(future.as_mut().poll(&mut cx), Poll::Pending);
                // A paused output reader cannot stop a reconcile from writing its shim.
                drop(gate.acquire(Use::Write));
                assert_eq!(future.as_mut().poll(&mut cx), Poll::Ready(Ok(42)));
            });
        });
    }

    #[test]
    fn a_busy_gate_does_not_hold_back_the_result_of_a_started_child() {
        bounded(|| {
            for (busy, usage) in [("writer", Use::Write), ("creation", Use::Create)] {
                let gate = Arc::new(Gate::new(true));
                let (tx, rx) = mpsc::channel();
                let result = tauri::async_runtime::block_on(async {
                    let mut started = false;
                    let child = poll_fn(|_| {
                        if started {
                            return Poll::Ready("exited");
                        }
                        started = true;
                        Poll::Pending
                    });
                    let mut future =
                        std::pin::pin!(gate.create_by(after(Duration::from_secs(60)), child));
                    let mut cx = Context::from_waker(Waker::noop());
                    assert_eq!(future.as_mut().poll(&mut cx), Poll::Pending);
                    // The child has started. Close the gate and queue another writer behind it.
                    let held = gate.acquire(usage);
                    let writer = acquire_on_thread(&gate, Use::Write, "writer", &tx);
                    wait_until_queued(&gate, Use::Write);
                    let result = future.as_mut().poll(&mut cx);
                    drop(held);
                    writer.join().unwrap();
                    result
                });
                assert_eq!(result, Poll::Ready(Ok("exited")), "held by a {busy}");
                assert_eq!(rx.try_recv(), Ok("writer"));
            }
        });
    }

    #[test]
    fn an_async_spawn_meets_its_deadline_at_a_busy_gate_and_starts_nothing() {
        for (busy, usage) in [("writer", Use::Write), ("creation", Use::Create)] {
            let gate = Arc::new(Gate::new(true));
            let held = gate.acquire(usage);
            let (tx, rx) = mpsc::channel();
            let waiting = gate.clone();
            let caller = std::thread::spawn(move || {
                let mut started = false;
                let result = tauri::async_runtime::block_on(async {
                    let spawn = async { started = true };
                    waiting
                        .create_by(after(Duration::from_millis(50)), spawn)
                        .await
                });
                tx.send((result, started)).unwrap();
            });
            let result = rx.recv_timeout(Duration::from_secs(5));
            drop(held);
            caller.join().unwrap();
            assert_eq!(result, Ok((Err(DeadlinePassed), false)), "held by a {busy}");
        }
    }

    /// Poll for the first time after `deadline`, or before it at a held gate and again once the gate
    /// is open and the deadline has passed. `None` means the early poll itself came too late.
    async fn poll_after_deadline(waited: bool, delay: Duration) -> Option<(bool, bool)> {
        let gate = Gate::new(true);
        let mut started = false;
        let deadline = after(delay);
        let mut future = Box::pin(gate.create_by(deadline, async { started = true }));
        let mut cx = Context::from_waker(Waker::noop());
        if waited {
            let _held = gate.acquire(Use::Write);
            if future.as_mut().poll(&mut cx).is_ready() {
                return None;
            }
        }
        while tokio::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        let refused = future.as_mut().poll(&mut cx) == Poll::Ready(Err(DeadlinePassed));
        drop(future);
        Some((refused, started))
    }

    #[test]
    fn a_gate_that_opens_after_the_deadline_starts_nothing() {
        for waited in [true, false] {
            // On its own thread, so a poll that blocks at the gate fails here instead of hanging.
            let (tx, rx) = mpsc::channel();
            std::thread::spawn(move || {
                // A loaded machine may need a later deadline to be seen waiting before it.
                let result = [20, 200, 2000].into_iter().find_map(|delay| {
                    let case = poll_after_deadline(waited, Duration::from_millis(delay));
                    tauri::async_runtime::block_on(case)
                });
                tx.send(result)
            });
            assert_eq!(
                rx.recv_timeout(Duration::from_secs(10)),
                Ok(Some((true, false))),
                "waited at the gate: {waited}"
            );
        }
    }

    #[test]
    fn an_async_spawn_is_woken_when_the_gate_admits_it() {
        let gate = Arc::new(Gate::new(true));
        let (tx, rx) = mpsc::channel();
        let writer = gate.acquire(Use::Write);
        let waiting = gate.clone();
        let caller = std::thread::spawn(move || {
            tauri::async_runtime::block_on(async {
                waiting
                    .create_by(after(Duration::from_secs(60)), async {
                        tx.send(()).unwrap()
                    })
                    .await
            })
        });
        let deadline = Instant::now() + Duration::from_secs(5);
        while gate.access().wakers.is_empty() {
            assert!(Instant::now() < deadline, "the future never registered");
            std::thread::sleep(Duration::from_millis(1));
        }
        assert!(rx.try_recv().is_err());
        drop(writer);
        rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(caller.join().unwrap(), Ok(()));
    }

    #[test]
    fn failed_spawns_release_the_guard() {
        let result = with_spawn(|| std::process::Command::new("/ocx-missing-executable").spawn());
        assert!(result.is_err());
        drop(executable_write());
    }
}
