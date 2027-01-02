use super::*;
use std::{ffi::c_void, os::windows::ffi::OsStrExt, ptr};
type Ptr = *mut c_void;
const UNSAFE: &str = "private-acl-unsafe";
const ACL_REVISION: u32 = 2;
const FULL_CONTROL: u32 = 0x1f01ff;
// FILE_GENERIC_READ | FILE_GENERIC_EXECUTE | GENERIC_READ | GENERIC_EXECUTE
const READ_ONLY: u32 = 0x1200a9 | 0x80000000 | 0x20000000;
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
    fn ConvertSidToStringSidW(sid: Ptr, text: *mut Ptr) -> i32;
    fn LookupAccountSidW(
        system: *const u16,
        sid: Ptr,
        name: *mut u16,
        name_size: *mut u32,
        domain: *mut u16,
        domain_size: *mut u32,
        usage: *mut u32,
    ) -> i32;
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
fn sid_text(sid: Ptr) -> Result<String> {
    let mut text = ptr::null_mut();
    // SAFETY: callers pass a SID that IsValidSid accepted; Local frees the returned string.
    if unsafe { ConvertSidToStringSidW(sid, &mut text) } == 0 {
        return Err(UNSAFE.into());
    }
    let text = Local(text);
    let start = text.0.cast::<u16>();
    // SAFETY: the string is NUL-terminated and lives until `text` drops.
    let units = unsafe {
        let length = (0..).take_while(|i| *start.add(*i) != 0).count();
        std::slice::from_raw_parts(start, length)
    };
    Ok(String::from_utf16_lossy(units))
}
fn account_name(sid: Ptr) -> Option<String> {
    let mut name = [0u16; 257];
    let mut domain = [0u16; 257];
    let mut name_size = name.len() as u32;
    let mut domain_size = domain.len() as u32;
    let mut usage = 0;
    // SAFETY: the SID is valid, and both sizes state the capacity of their buffers.
    let found = unsafe {
        LookupAccountSidW(
            ptr::null(),
            sid,
            name.as_mut_ptr(),
            &mut name_size,
            domain.as_mut_ptr(),
            &mut domain_size,
            &mut usage,
        )
    };
    if found == 0 {
        return None;
    }
    let name = String::from_utf16_lossy(&name[..name_size as usize]);
    let domain = String::from_utf16_lossy(&domain[..domain_size as usize]);
    Some(if domain.is_empty() {
        name
    } else {
        format!("{domain}\\{name}")
    })
}
/// Names the account whose entry blocks `path` and the icacls command that removes it.
/// icacls reports success but keeps an inherited entry, also when one call does both steps.
fn entry_refusal(
    path: &Path,
    sid: Ptr,
    inherited: bool,
    problem: &str,
    removal: &str,
) -> Result<String> {
    let id = sid_text(sid)?;
    let account = account_name(sid).unwrap_or_else(|| id.clone());
    let path = path.display();
    let inheritance = if inherited {
        format!("icacls \"{path}\" /inheritance:d and then: ")
    } else {
        String::new()
    };
    Ok(format!(
        "{UNSAFE}: {path} {problem} {account}. To fix it, run: {inheritance}icacls \"{path}\" {removal} *{id}"
    ))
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
    // An elevated process creates files owned by Administrators, who may hold full control anyway.
    if unsafe { EqualSid(owner, user[0] as Ptr) } == 0
        && unsafe { EqualSid(owner, (&mut admins as *mut Sid).cast()) } == 0
    {
        let owner = account_name(owner).map_or_else(|| sid_text(owner), Ok)?;
        let id = sid_text(user[0] as Ptr)?;
        let path = path.display();
        return Err(format!(
            "{UNSAFE}: {path} belongs to {owner}. To fix it, run as administrator: icacls \"{path}\" /setowner *{id}"
        ));
    }
    if root && control & 0x1000 == 0 {
        let path = path.display();
        return Err(format!(
            "{UNSAFE}: {path} inherits permissions from its parent folder. To fix it, run: icacls \"{path}\" /inheritance:d"
        ));
    }
    let mut full_control = false;
    for i in 0..unsafe { (*dacl).count } as u32 {
        let mut ace = ptr::null_mut();
        if unsafe { GetAce(dacl, i, &mut ace) } == 0 || ace.is_null() {
            return Err(UNSAFE.into());
        }
        let header = unsafe { &*ace.cast::<AceHeader>() };
        if header.kind > 1 || header.size < 16 || root && header.flags & 0x10 != 0 {
            return Err(UNSAFE.into());
        }
        let denies = header.kind == 1;
        let inherited = header.flags & 0x10 != 0;
        let mask = unsafe { *ace.cast::<u8>().add(4).cast::<u32>() };
        let sid = unsafe { ace.cast::<u8>().add(8).cast::<c_void>() };
        if unsafe { IsValidSid(sid) } == 0 || unsafe { GetLengthSid(sid) } + 8 > header.size as u32
        {
            return Err(UNSAFE.into());
        }
        if denies {
            return Err(entry_refusal(
                path,
                sid,
                inherited,
                "denies access to",
                "/remove:d",
            )?);
        }
        let is_user = unsafe { EqualSid(sid, user[0] as Ptr) } != 0;
        if !is_user
            && unsafe { EqualSid(sid, (&mut system as *mut Sid).cast()) } == 0
            && unsafe { EqualSid(sid, (&mut admins as *mut Sid).cast()) } == 0
        {
            // The root only lists its children, and each child has a protected ACL of its own.
            let read_only = mask & !READ_ONLY == 0;
            if !(root && read_only) {
                let access = if read_only { "read" } else { "write" };
                return Err(entry_refusal(
                    path,
                    sid,
                    inherited,
                    &format!("gives {access} access to"),
                    "/remove:g",
                )?);
            }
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
