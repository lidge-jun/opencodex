use std::ffi::c_void;
use std::fs::File;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::FromRawHandle;
use std::path::Path;
use std::ptr;

type Ptr = *mut c_void;
const ACL_REVISION: u32 = 2;
const FULL_CONTROL: u32 = 0x1f01ff;
const OBJECT_INHERIT_ACE: u32 = 0x1;
const CONTAINER_INHERIT_ACE: u32 = 0x2;
const SE_FILE_OBJECT: u32 = 1;
const DACL_SECURITY_INFORMATION: u32 = 4;
const PROTECTED_DACL_SECURITY_INFORMATION: u32 = 0x80000000;

#[repr(C)]
struct Acl {
    revision: u8,
    reserved: u8,
    size: u16,
    count: u16,
    reserved2: u16,
}

#[repr(C)]
struct AceHeader {
    kind: u8,
    flags: u8,
    size: u16,
}

#[repr(C)]
struct SecurityDescriptor {
    revision: u8,
    reserved: u8,
    control: u16,
    owner: Ptr,
    group: Ptr,
    sacl: Ptr,
    dacl: Ptr,
}

#[repr(C)]
struct SecurityAttributes {
    length: u32,
    descriptor: Ptr,
    inherit_handle: i32,
}

#[link(name = "advapi32")]
unsafe extern "system" {
    fn OpenProcessToken(process: Ptr, access: u32, token: *mut Ptr) -> i32;
    fn GetTokenInformation(token: Ptr, class: u32, info: Ptr, size: u32, needed: *mut u32) -> i32;
    fn CreateWellKnownSid(kind: u32, domain: Ptr, sid: Ptr, size: *mut u32) -> i32;
    fn InitializeAcl(acl: *mut Acl, size: u32, revision: u32) -> i32;
    fn AddAccessAllowedAceEx(acl: *mut Acl, revision: u32, flags: u32, mask: u32, sid: Ptr) -> i32;
    fn SetNamedSecurityInfoW(
        name: *mut u16,
        kind: u32,
        info: u32,
        owner: Ptr,
        group: Ptr,
        dacl: *mut Acl,
        sacl: *mut Acl,
    ) -> u32;
    fn GetNamedSecurityInfoW(
        name: *const u16,
        kind: u32,
        info: u32,
        owner: *mut Ptr,
        group: *mut Ptr,
        dacl: *mut *mut Acl,
        sacl: *mut *mut Acl,
        descriptor: *mut Ptr,
    ) -> u32;
    fn GetSecurityDescriptorControl(descriptor: Ptr, control: *mut u16, revision: *mut u32) -> i32;
    fn GetSecurityDescriptorDacl(
        descriptor: Ptr,
        present: *mut i32,
        dacl: *mut *mut Acl,
        defaulted: *mut i32,
    ) -> i32;
    fn EqualSid(a: Ptr, b: Ptr) -> i32;
    fn IsValidSid(sid: Ptr) -> i32;
    fn IsValidAcl(acl: *mut Acl) -> i32;
    fn GetAce(acl: *mut Acl, index: u32, ace: *mut Ptr) -> i32;
    fn GetLengthSid(sid: Ptr) -> u32;
    fn InitializeSecurityDescriptor(descriptor: Ptr, revision: u32) -> i32;
    fn SetSecurityDescriptorDacl(
        descriptor: Ptr,
        present: i32,
        dacl: *mut Acl,
        defaulted: i32,
    ) -> i32;
    fn SetSecurityDescriptorControl(descriptor: Ptr, mask: u16, control: u16) -> i32;
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetCurrentProcess() -> Ptr;
    fn CloseHandle(handle: Ptr) -> i32;
    fn LocalFree(memory: Ptr) -> Ptr;
    fn CreateFileW(
        name: *const u16,
        access: u32,
        share: u32,
        attributes: *mut SecurityAttributes,
        disposition: u32,
        flags: u32,
        template: Ptr,
    ) -> Ptr;
}

struct Local(Ptr);
impl Drop for Local {
    fn drop(&mut self) {
        if !self.0.is_null() {
            // SAFETY: `self.0` was allocated by `GetNamedSecurityInfoW`.
            unsafe {
                LocalFree(self.0);
            }
        }
    }
}

struct Token(Ptr);
impl Drop for Token {
    fn drop(&mut self) {
        // SAFETY: `self.0` is an open process token handle.
        unsafe {
            CloseHandle(self.0);
        }
    }
}

fn current_user_sid() -> Result<Vec<usize>, String> {
    let mut token = ptr::null_mut();
    // SAFETY: Queries current process token for TOKEN_QUERY (0x8).
    if unsafe { OpenProcessToken(GetCurrentProcess(), 0x8, &mut token) } == 0 {
        return Err("private-acl-unsafe: OpenProcessToken failed".to_owned());
    }
    let token = Token(token);
    let mut needed = 0u32;
    // SAFETY: First call sizes TokenUser (1).
    unsafe {
        GetTokenInformation(token.0, 1, ptr::null_mut(), 0, &mut needed);
    }
    if needed < std::mem::size_of::<usize>() as u32 || needed > 65536 {
        return Err("private-acl-unsafe: invalid token user size".to_owned());
    }
    let mut buf = vec![0usize; (needed as usize).div_ceil(std::mem::size_of::<usize>())];
    // SAFETY: `buf` has `>= needed` bytes aligned to `usize`.
    if unsafe { GetTokenInformation(token.0, 1, buf.as_mut_ptr().cast(), needed, &mut needed) } == 0
    {
        return Err("private-acl-unsafe: GetTokenInformation failed".to_owned());
    }
    // SAFETY: `buf[0]` holds the `PSID` pointer inside `TOKEN_USER`.
    if unsafe { IsValidSid(buf[0] as Ptr) } == 0 {
        return Err("private-acl-unsafe: invalid user SID".to_owned());
    }
    Ok(buf)
}

fn wide_nul(path: &Path) -> Result<Vec<u16>, String> {
    let out: Vec<u16> = path.as_os_str().encode_wide().collect();
    if out.contains(&0) {
        return Err("private-acl-unsafe: interior NUL".to_owned());
    }
    Ok(out.into_iter().chain(Some(0)).collect())
}

fn well_known_sid(kind: u32) -> Result<[u32; 17], String> {
    let mut sid = [0u32; 17];
    let mut size = std::mem::size_of_val(&sid) as u32;
    // SAFETY: `sid` is 68 bytes (SECURITY_MAX_SID_SIZE), DWORD-aligned.
    if unsafe { CreateWellKnownSid(kind, ptr::null_mut(), sid.as_mut_ptr().cast(), &mut size) } == 0
    {
        return Err("private-acl-unsafe: CreateWellKnownSid failed".to_owned());
    }
    Ok(sid)
}

struct PrivateAcl {
    user: Vec<usize>,
    system: [u32; 17],
    admins: [u32; 17],
    acl_buf: Vec<u32>,
}

fn private_acl(directory: bool) -> Result<PrivateAcl, String> {
    let user = current_user_sid()?;
    let mut system = well_known_sid(22)?;
    let mut admins = well_known_sid(26)?;
    let sids: Vec<Ptr> = if directory {
        vec![
            user[0] as Ptr,
            system.as_mut_ptr().cast(),
            admins.as_mut_ptr().cast(),
        ]
    } else {
        vec![user[0] as Ptr]
    };
    // SAFETY: All 3 SIDs were validated by `IsValidSid` / `CreateWellKnownSid`.
    let acl_bytes = std::mem::size_of::<Acl>() as u32
        + sids
            .iter()
            .map(|&s| 8 + unsafe { GetLengthSid(s) })
            .sum::<u32>();
    let mut acl_buf = vec![0u32; (acl_bytes as usize).div_ceil(std::mem::size_of::<u32>())];
    let acl_ptr = acl_buf.as_mut_ptr().cast::<Acl>();
    let flags = if directory {
        OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE
    } else {
        0
    };
    // SAFETY: `acl_buf` has `>= acl_bytes` DWORD-aligned capacity.
    if unsafe { InitializeAcl(acl_ptr, acl_bytes, ACL_REVISION) } == 0 {
        return Err("private-acl-unsafe: InitializeAcl failed".to_owned());
    }
    for &sid in &sids {
        // SAFETY: `acl_ptr` initialized with exact room for `sids`.
        if unsafe { AddAccessAllowedAceEx(acl_ptr, ACL_REVISION, flags, FULL_CONTROL, sid) } == 0 {
            return Err("private-acl-unsafe: AddAccessAllowedAceEx failed".to_owned());
        }
    }
    Ok(PrivateAcl {
        user,
        system,
        admins,
        acl_buf,
    })
}

/// Verify, without changing it, that an existing file carries the protected owner-only DACL.
pub fn verify_private_file(path: &Path) -> Result<(), String> {
    let mut acl = private_acl(false)?;
    verify(path, false, &acl.user, &mut acl.system, &mut acl.admins)
}

pub fn harden_and_verify(path: &Path, directory: bool) -> Result<(), String> {
    let mut acl = private_acl(directory)?;
    let acl_ptr = acl.acl_buf.as_mut_ptr().cast::<Acl>();
    let mut wname = wide_nul(path)?;
    // SAFETY: Applies protected DACL to `wname`.
    if unsafe {
        SetNamedSecurityInfoW(
            wname.as_mut_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            ptr::null_mut(),
            ptr::null_mut(),
            acl_ptr,
            ptr::null_mut(),
        )
    } != 0
    {
        return Err(format!(
            "private-acl-unsafe: SetNamedSecurityInfoW failed on {}",
            path.display()
        ));
    }
    verify(path, directory, &acl.user, &mut acl.system, &mut acl.admins)
}

/// Create an exclusive file with its protected DACL installed by the kernel at creation.
pub fn create_private_file(path: &Path) -> Result<File, String> {
    let mut acl = private_acl(false)?;
    let mut descriptor = SecurityDescriptor {
        revision: 0,
        reserved: 0,
        control: 0,
        owner: ptr::null_mut(),
        group: ptr::null_mut(),
        sacl: ptr::null_mut(),
        dacl: ptr::null_mut(),
    };
    let descriptor_ptr = (&mut descriptor as *mut SecurityDescriptor).cast::<c_void>();
    // SAFETY: The descriptor and ACL are initialized, aligned and live through CreateFileW.
    if unsafe { InitializeSecurityDescriptor(descriptor_ptr, 1) } == 0
        || unsafe {
            SetSecurityDescriptorDacl(descriptor_ptr, 1, acl.acl_buf.as_mut_ptr().cast(), 0)
        } == 0
        || unsafe { SetSecurityDescriptorControl(descriptor_ptr, 0x1000, 0x1000) } == 0
    {
        return Err("private-acl-unsafe: security descriptor initialization failed".to_owned());
    }
    let mut attributes = SecurityAttributes {
        length: std::mem::size_of::<SecurityAttributes>() as u32,
        descriptor: descriptor_ptr,
        inherit_handle: 0,
    };
    let wname = wide_nul(path)?;
    // SAFETY: The path and security attributes stay live for the call; CREATE_NEW cannot replace a file.
    let handle = unsafe {
        CreateFileW(
            wname.as_ptr(),
            0x40000000,
            0x00000007,
            &mut attributes,
            1,
            0x00000080,
            ptr::null_mut(),
        )
    };
    if handle == (-1isize as Ptr) {
        return Err(format!(
            "private-acl-unsafe: create failed: {}",
            std::io::Error::last_os_error()
        ));
    }
    // SAFETY: CreateFileW returned a newly owned file handle.
    let file = unsafe { File::from_raw_handle(handle) };
    verify(path, false, &acl.user, &mut acl.system, &mut acl.admins)?;
    Ok(file)
}

fn verify(
    path: &Path,
    root: bool,
    user: &[usize],
    system: &mut [u32; 17],
    admins: &mut [u32; 17],
) -> Result<(), String> {
    let wname = wide_nul(path)?;
    let mut owner = ptr::null_mut();
    let mut dacl = ptr::null_mut();
    let mut desc = ptr::null_mut();
    // SAFETY: Reads owner + DACL into LocalAlloc'd security descriptor.
    let rc = unsafe {
        GetNamedSecurityInfoW(
            wname.as_ptr(),
            SE_FILE_OBJECT,
            1 | DACL_SECURITY_INFORMATION,
            &mut owner,
            ptr::null_mut(),
            &mut dacl,
            ptr::null_mut(),
            &mut desc,
        )
    };
    let desc = Local(desc);
    if rc != 0 || desc.0.is_null() || owner.is_null() || dacl.is_null() {
        return Err("private-acl-unsafe: GetNamedSecurityInfoW failed".to_owned());
    }
    let mut control = 0u16;
    let mut rev = 0u32;
    let mut present = 0i32;
    let mut defaulted = 0i32;
    // SAFETY: Inspects valid security descriptor `desc.0`.
    let ok = unsafe {
        GetSecurityDescriptorControl(desc.0, &mut control, &mut rev) != 0
            && GetSecurityDescriptorDacl(desc.0, &mut present, &mut dacl, &mut defaulted) != 0
            && present != 0
            && !dacl.is_null()
            && IsValidAcl(dacl) != 0
            && IsValidSid(owner) != 0
            && (EqualSid(owner, user[0] as Ptr) != 0
                || EqualSid(owner, admins.as_mut_ptr().cast()) != 0)
            && control & 0x1000 != 0
    };
    if !ok {
        return Err("private-acl-unsafe: DACL header/owner verification failed".to_owned());
    }
    let mut user_fc = false;
    // SAFETY: `dacl` was validated by `IsValidAcl`.
    let ace_count = unsafe { (*dacl).count } as u32;
    for i in 0..ace_count {
        let mut ace = ptr::null_mut();
        // SAFETY: `i < ace_count`.
        if unsafe { GetAce(dacl, i, &mut ace) } == 0 || ace.is_null() {
            return Err("private-acl-unsafe: GetAce failed".to_owned());
        }
        // SAFETY: `ace` points to a valid ACE inside `dacl`.
        let hdr = unsafe { &*ace.cast::<AceHeader>() };
        if hdr.kind != 0 || hdr.size < 16 || (root && hdr.flags & 0x10 != 0) {
            return Err("private-acl-unsafe: unexpected ACE kind/flags".to_owned());
        }
        // SAFETY: ACCESS_ALLOWED_ACE has mask at +4 and SID at +8.
        let mask = unsafe { *ace.cast::<u8>().add(4).cast::<u32>() };
        let sid = unsafe { ace.cast::<u8>().add(8).cast::<c_void>() };
        // SAFETY: Bounds-checks SID inside `hdr.size`.
        if unsafe { IsValidSid(sid) } == 0 || unsafe { GetLengthSid(sid) } + 8 > hdr.size as u32 {
            return Err("private-acl-unsafe: invalid ACE SID".to_owned());
        }
        // SAFETY: Compares valid SIDs.
        let is_user = unsafe { EqualSid(sid, user[0] as Ptr) } != 0;
        let is_sys = unsafe { EqualSid(sid, system.as_mut_ptr().cast()) } != 0;
        let is_adm = unsafe { EqualSid(sid, admins.as_mut_ptr().cast()) } != 0;
        if !is_user && !is_sys && !is_adm {
            return Err("private-acl-unsafe: foreign ACE present".to_owned());
        }
        user_fc |= is_user
            && hdr.flags & 0x8 == 0
            && (mask & FULL_CONTROL == FULL_CONTROL || mask & 0x10000000 != 0);
    }
    if !user_fc {
        return Err("private-acl-unsafe: missing current-user FullControl ACE".to_owned());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::io::Write;
    use std::process::Command;

    #[test]
    fn regular_replacement_is_private_under_a_permissive_parent() {
        struct Scratch(std::path::PathBuf);
        impl Drop for Scratch {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }

        let root = std::env::temp_dir().join(format!(
            "ocx-child-acl-{}-{}",
            std::process::id(),
            crate::platform::random_hex(6).unwrap()
        ));
        fs::create_dir(&root).unwrap();
        let _scratch = Scratch(root.clone());
        #[expect(
            clippy::disallowed_methods,
            reason = "Windows ACL test grants access with the system utility"
        )]
        let grant = Command::new("icacls")
            .arg(&root)
            .args(["/grant", "*S-1-1-0:(OI)(CI)F"])
            .output()
            .unwrap();
        assert!(
            grant.status.success(),
            "could not make fixture parent permissive"
        );
        let config = root.join("config.toml");
        fs::write(&config, b"original").unwrap();
        harden_and_verify(&config, false).unwrap();

        let temp = root.join("new-private.tmp");
        let mut created = create_private_file(&temp).unwrap();
        let user = current_user_sid().unwrap();
        let mut system = well_known_sid(22).unwrap();
        let mut admins = well_known_sid(26).unwrap();
        verify(&temp, false, &user, &mut system, &mut admins).unwrap();
        created.write_all(b"fixture").unwrap();
        drop(created);

        crate::platform::write_regular_atomic(&config, b"replacement").unwrap();
        verify(&config, false, &user, &mut system, &mut admins).unwrap();
        assert_eq!(fs::read(config).unwrap(), b"replacement");
    }
}
