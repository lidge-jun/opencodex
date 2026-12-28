import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { assertSafePort } from "../drive/guards";
import { errorText } from "../drive/launch";
import { ReplyEditor, type FrameEdit } from "./reply-editor";
import { RequestReader } from "./request-reader";

export interface RelayFault {
  editReply?: FrameEdit;
  /** What happens to the far side of a connection that carried a POST once the near side has closed. Without it, it closes too. */
  afterClose?: { do: "hold" } | { do: "delay"; ms: number };
  /** Sends every POST once more on a connection of its own, before the first byte of its answer is passed on. */
  isPostRepeated?: boolean;
  onPost?: () => void;
}

/** One relayed connection. The near side opened it, the far side is the server behind the relay. */
export interface RelayedConnection {
  carriedPost: boolean;
  isNearOpen: boolean;
  isFarOpen: boolean;
}

export interface Relay {
  baseUrl: string;
  port: number;
  connections: () => RelayedConnection[];
  /** Everything that made the relay give up on a connection. */
  problems: string[];
  /** Ends every connection that is still open on either side, and returns when all of them have closed. */
  close: () => Promise<void>;
}

/**
 * Without a fault every byte passes through unchanged, and when one side ends the connection the other one is ended too.
 * A reset arrives as an ordinary end, so a case that scripts one, such as R07C, is not for the live faults.
 */
export async function startRelay(target: string, fault: RelayFault = {}): Promise<Relay> {
  const to = new URL(target);
  const sockets = new Map<Socket, Promise<void>>();
  const delays = new Set<ReturnType<typeof setTimeout>>();
  const connections: RelayedConnection[] = [];
  const problems: string[] = [];
  let closing: Promise<void> | undefined;

  const track = (socket: Socket): Socket => {
    sockets.set(socket, new Promise((resolve) => {
      socket.once("close", () => {
        sockets.delete(socket);
        resolve();
      });
    }));
    // A reset ends the socket, and "close" follows.
    socket.on("error", () => socket.destroy());
    socket.setNoDelay(true);
    return socket;
  };
  const open = (allowHalfOpen: boolean) => track(connect({ host: to.hostname, port: Number(to.port), allowHalfOpen }));

  const pass = (from: Socket, into: Socket, bytes: Buffer) => {
    if (bytes.length === 0 || into.destroyed || into.writableEnded || into.write(bytes)) return;
    from.pause();
    const resume = () => {
      into.off("drain", resume);
      into.off("close", resume);
      from.resume();
    };
    into.once("drain", resume);
    into.once("close", resume);
  };
  /** Closes a socket after the bytes that were already handed to it. */
  const finish = (socket: Socket) => {
    if (!socket.destroyed) socket.end(() => socket.destroy());
  };
  const repeat = async (request: Buffer) => {
    const socket = open(false);
    const closed = sockets.get(socket);
    socket.resume();
    socket.write(request);
    await closed;
  };

  const server = createServer({ allowHalfOpen: true }, (near) => {
    track(near);
    if (closing) return near.destroy();
    const far = open(true);
    const connection: RelayedConnection = { carriedPost: false, isNearOpen: true, isFarOpen: true };
    connections.push(connection);
    const editor = fault.editReply ? new ReplyEditor(fault.editReply) : null;
    const requests = new RequestReader();
    let answered = 0;
    let isLeaving = false;
    const attempt = (step: () => void) => {
      try {
        step();
      } catch (error) {
        problems.push(errorText(error));
        far.destroy();
        near.destroy();
      }
    };

    near.on("data", (bytes: Buffer) => attempt(() => {
      const before = requests.count;
      requests.push(bytes);
      if (requests.count > before && requests.method === "POST") {
        connection.carriedPost = true;
        fault.onPost?.();
      }
      pass(near, far, bytes);
    }));
    const answer = (bytes: Buffer) => attempt(() => pass(far, near, editor ? editor.push(bytes) : bytes));
    far.on("data", (bytes: Buffer) => attempt(() => {
      const isFirst = requests.count > answered;
      answered = requests.count;
      if (!isFirst || requests.method !== "POST" || !fault.isPostRepeated) return answer(bytes);
      const request = requests.last();
      if (request === null) throw new Error("A request was answered before its end, so it cannot be repeated");
      far.pause();
      void repeat(request).then(() => {
        answer(bytes);
        far.resume();
      });
    }));

    /** The near side has gone. It cannot take anything any more, also when it only sent its end so far. */
    const leave = () => {
      if (isLeaving) return;
      isLeaving = true;
      finish(near);
      const policy = connection.carriedPost && !closing ? fault.afterClose : undefined;
      if (!policy) return finish(far);
      if (policy.do === "hold") return;
      const delay = setTimeout(() => {
        delays.delete(delay);
        finish(far);
      }, policy.ms);
      delays.add(delay);
      far.once("close", () => {
        clearTimeout(delay);
        delays.delete(delay);
      });
    };
    near.once("end", leave);
    near.once("close", () => {
      connection.isNearOpen = false;
      leave();
    });
    far.once("end", () => finish(near));
    far.once("close", () => {
      connection.isFarOpen = false;
      finish(near);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = assertSafePort((server.address() as AddressInfo).port);

  const close = async () => {
    const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
    for (const delay of delays) clearTimeout(delay);
    delays.clear();
    // A repeated request can open a socket while the others close.
    while (sockets.size > 0) {
      const open = [...sockets];
      for (const [socket] of open) socket.destroy();
      await Promise.all(open.map(([, closed]) => closed));
    }
    await stopped;
  };
  return {
    baseUrl: "http://127.0.0.1:" + port, port, problems,
    connections: () => connections.map((connection) => ({ ...connection })),
    close: () => (closing ??= close()),
  };
}
