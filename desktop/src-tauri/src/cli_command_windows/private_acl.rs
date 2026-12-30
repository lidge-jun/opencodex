use super::*;
use std::{ffi::c_void, os::windows::ffi::OsStrExt, ptr};
type Ptr = *mut c_void;
const UNSAFE: &str = "private-acl-unsafe";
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
struct Sid {
    revision: u8,
    count: u8,
    authority: [u8; 6],
    sub: [u32; 2],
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
}
#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetCurrentProcess() -> Ptr;
    fn CloseHandle(handle: Ptr) -> i32;
    fn LocalFree(memory: Ptr) -> Ptr;
}
struct Local(Ptr);
impl Drop for Local {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                LocalFree(self.0);
            }
        }
    }
}
struct Token(Ptr);
impl Drop for Token {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}
fn user() -> Result<Vec<usize>> {
    let mut token = ptr::null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), 0x8, &mut token) } == 0 {
        return Err(UNSAFE.into());
    }
    let token = Token(token);
    let mut needed = 0;
    unsafe {
        GetTokenInformation(token.0, 1, ptr::null_mut(), 0, &mut needed);
    }
    if needed < std::mem::size_of::<usize>() as u32 || needed > 65536 {
        return Err(UNSAFE.into());
    }
    let mut bytes = vec![0usize; (needed as usize).div_ceil(std::mem::size_of::<usize>())];
    if unsafe { GetTokenInformation(token.0, 1, bytes.as_mut_ptr().cast(), needed, &mut needed) }
        == 0
    {
        return Err(UNSAFE.into());
    }
    if unsafe { IsValidSid(bytes[0] as Ptr) } == 0 {
        return Err(UNSAFE.into());
    }
    Ok(bytes)
}
fn wide(path: &Path) -> Result<Vec<u16>> {
    let out: Vec<_> = path.as_os_str().encode_wide().collect();
    if out.contains(&0) {
        return Err(UNSAFE.into());
    }
    Ok(out.into_iter().chain(Some(0)).collect())
}
pub fn verify(path: &Path, root: bool) -> Result<()> {
    let user = user()?;
    let name = wide(path)?;
    let mut owner = ptr::null_mut();
    let mut dacl = ptr::null_mut();
    let mut descriptor = ptr::null_mut();
    let code = unsafe {
        GetNamedSecurityInfoW(
            name.as_ptr(),
            1,
            1 | 4,
            &mut owner,
            ptr::null_mut(),
            &mut dacl,
            ptr::null_mut(),
            &mut descriptor,
        )
    };
    // Owner and DACL point inside this allocation; only the descriptor is freed.
    let descriptor = Local(descriptor);
    if code != 0 || descriptor.0.is_null() || owner.is_null() || dacl.is_null() {
        return Err(UNSAFE.into());
    }
    let mut control = 0;
    let mut revision = 0;
    let mut present = 0;
    let mut defaulted = 0;
    if unsafe { GetSecurityDescriptorControl(descriptor.0, &mut control, &mut revision) } == 0
        || unsafe {
            GetSecurityDescriptorDacl(descriptor.0, &mut present, &mut dacl, &mut defaulted)
        } == 0
        || present == 0
        || dacl.is_null()
        || unsafe { IsValidAcl(dacl) } == 0
        || unsafe { IsValidSid(owner) } == 0
        || unsafe { EqualSid(owner, user[0] as Ptr) } == 0
        || root && control & 0x1000 == 0
    {
        return Err(UNSAFE.into());
    }
    let mut system = Sid {
        revision: 1,
        count: 1,
        authority: [0, 0, 0, 0, 0, 5],
        sub: [18, 0],
    };
    let mut admins = Sid {
        revision: 1,
        count: 2,
        authority: [0, 0, 0, 0, 0, 5],
        sub: [32, 544],
    };
    let mut full_control = false;
    for i in 0..unsafe { (*dacl).count } as u32 {
        let mut ace = ptr::null_mut();
        if unsafe { GetAce(dacl, i, &mut ace) } == 0 || ace.is_null() {
            return Err(UNSAFE.into());
        }
        let header = unsafe { &*ace.cast::<AceHeader>() };
        if header.kind != 0 || header.size < 16 || root && header.flags & 0x10 != 0 {
            return Err(UNSAFE.into());
        }
        let mask = unsafe { *ace.cast::<u8>().add(4).cast::<u32>() };
        let sid = unsafe { ace.cast::<u8>().add(8).cast::<c_void>() };
        if unsafe { IsValidSid(sid) } == 0 || unsafe { GetLengthSid(sid) } + 8 > header.size as u32
        {
            return Err(UNSAFE.into());
        }
        let is_user = unsafe { EqualSid(sid, user[0] as Ptr) } != 0;
        if !is_user
            && unsafe { EqualSid(sid, (&mut system as *mut Sid).cast()) } == 0
            && unsafe { EqualSid(sid, (&mut admins as *mut Sid).cast()) } == 0
        {
            return Err(UNSAFE.into());
        }
        // INHERIT_ONLY_ACE does not grant this object access.
        full_control |= is_user
            && header.flags & 0x8 == 0
            && (mask & 0x1f01ff == 0x1f01ff || mask & 0x10000000 != 0);
    }
    if !full_control {
        return Err(UNSAFE.into());
    }
    Ok(())
}
fn well_known_sid(kind: u32) -> Result<[u32; 17]> {
    // SECURITY_MAX_SID_SIZE is 68 bytes. Caller-owned, DWORD-aligned storage
    // needs no LocalFree/FreeSid and remains alive while building the ACL.
    let mut sid = [0u32; 17];
    let mut size = std::mem::size_of_val(&sid) as u32;
    if unsafe { CreateWellKnownSid(kind, ptr::null_mut(), sid.as_mut_ptr().cast(), &mut size) } == 0
    {
        return Err(UNSAFE.into());
    }
    Ok(sid)
}
fn allowed_acl(sids: &[Ptr], flags: u32) -> Result<Vec<u32>> {
    let size = std::mem::size_of::<Acl>() as u32
        + sids
            .iter()
            .map(|sid| 8 + unsafe { GetLengthSid(*sid) })
            .sum::<u32>();
    let mut buffer = vec![0u32; (size as usize).div_ceil(std::mem::size_of::<u32>())];
    let acl = buffer.as_mut_ptr().cast::<Acl>();
    if unsafe { InitializeAcl(acl, size, ACL_REVISION) } == 0 {
        return Err(UNSAFE.into());
    }
    for sid in sids {
        if unsafe { AddAccessAllowedAceEx(acl, ACL_REVISION, flags, FULL_CONTROL, *sid) } == 0 {
            return Err(UNSAFE.into());
        }
    }
    Ok(buffer)
}
pub fn harden(path: &Path, directory: bool) -> Result<()> {
    let user = user()?;
    let mut system = well_known_sid(22)?; // WinLocalSystemSid
    let mut admins = well_known_sid(26)?; // WinBuiltinAdministratorsSid
    let mut acl = allowed_acl(
        &[
            user[0] as Ptr,
            system.as_mut_ptr().cast(),
            admins.as_mut_ptr().cast(),
        ],
        if directory {
            OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE
        } else {
            0
        },
    )?;
    let mut name = wide(path)?;
    if unsafe {
        SetNamedSecurityInfoW(
            name.as_mut_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            ptr::null_mut(),
            ptr::null_mut(),
            acl.as_mut_ptr().cast(),
            ptr::null_mut(),
        )
    } != 0
    {
        return Err(UNSAFE.into());
    }
    verify(path, directory)
}
#[cfg(test)]
mod tests;
