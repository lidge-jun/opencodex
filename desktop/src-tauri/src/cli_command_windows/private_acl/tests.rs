use super::*;
use crate::cli_command_record::{
    self as record,
    tests::{bundle, Temp},
    Record, Store,
};
#[link(name = "advapi32")]
unsafe extern "system" {
    fn AddAccessAllowedAce(acl: *mut Acl, revision: u32, mask: u32, sid: Ptr) -> i32;
}
const ERROR_INVALID_OWNER: u32 = 1307;
/// Protected DACL with full control for the user and one inheritable entry for BUILTIN\Users.
fn grant_users(path: &Path, mask: u32) {
    let user = user().unwrap();
    let mut users = well_known_sid(27).unwrap(); // WinBuiltinUsersSid
    let mut buffer = vec![0u32; 64];
    let acl = buffer.as_mut_ptr().cast::<Acl>();
    assert_ne!(unsafe { InitializeAcl(acl, 256, ACL_REVISION) }, 0);
    for (sid, mask) in [
        (user[0] as Ptr, FULL_CONTROL),
        (users.as_mut_ptr().cast(), mask),
    ] {
        assert_ne!(
            unsafe { AddAccessAllowedAceEx(acl, ACL_REVISION, 0x3, mask, sid) },
            0
        );
    }
    let mut name = wide(path).unwrap();
    assert_eq!(
        unsafe {
            SetNamedSecurityInfoW(
                name.as_mut_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                ptr::null_mut(),
                ptr::null_mut(),
                acl,
                ptr::null_mut(),
            )
        },
        0
    );
}
#[test]
fn read_only_entry_on_the_root_keeps_the_store_usable_and_out_of_its_files() {
    let t = Temp::new();
    let root = t.0.join("root");
    std::fs::create_dir(&root).unwrap();
    grant_users(&root, 0x1200a9);
    let store = Store::open(root.clone(), vec![]).unwrap();
    store.save(&Record::fresh(bundle())).unwrap();
    drop(store);
    Store::open(root.clone(), vec![]).unwrap();

    let file = root.join("cli.json");
    grant_users(&file, 0x1200a9);
    let refusal = Store::open(root, vec![]).err().unwrap();
    assert!(refusal.contains("gives read access to"), "{refusal}");
}
#[test]
fn entry_a_file_inherits_from_the_root_is_refused_with_inheritance_disabled_first() {
    let t = Temp::new();
    let root = t.0.join("root");
    std::fs::create_dir(&root).unwrap();
    grant_users(&root, 0x1200a9);
    let lock = root.join("cli.lock");
    std::fs::write(&lock, b"").unwrap();
    let refusal = Store::open(root, vec![]).err().unwrap();
    let lock = lock.display();
    let removal = format!(
        "run: icacls \"{lock}\" /inheritance:d and then: icacls \"{lock}\" /remove:g *S-1-5-32-545"
    );
    assert!(refusal.ends_with(&removal), "{refusal}");
}
#[test]
fn every_kind_of_write_access_is_refused_with_the_command_that_removes_it() {
    let t = Temp::new();
    let root = t.0.join("root");
    std::fs::create_dir(&root).unwrap();
    // Add file, add folder, delete child, write attributes, DELETE, WRITE_DAC, WRITE_OWNER,
    // GENERIC_ALL and GENERIC_WRITE.
    for write in [
        0x2, 0x4, 0x40, 0x100, 0x10000, 0x40000, 0x80000, 0x10000000, 0x40000000,
    ] {
        grant_users(&root, 0x1200a9 | write);
        let refusal = verify(&root, true).unwrap_err();
        let removal = format!("icacls \"{}\" /remove:g *S-1-5-32-545", root.display());
        assert!(refusal.contains("gives write access to"), "{refusal}");
        assert!(refusal.ends_with(&removal), "{refusal}");
    }
}
#[test]
fn store_owned_by_administrators_is_usable() {
    let t = Temp::new();
    let root = t.0.join("root");
    record::private_dir(&root).unwrap();
    let mut admins = well_known_sid(26).unwrap();
    let mut name = wide(&root).unwrap();
    let code = unsafe {
        SetNamedSecurityInfoW(
            name.as_mut_ptr(),
            SE_FILE_OBJECT,
            1, // OWNER_SECURITY_INFORMATION
            admins.as_mut_ptr().cast(),
            ptr::null_mut(),
            ptr::null_mut(),
            ptr::null_mut(),
        )
    };
    if code == ERROR_INVALID_OWNER {
        eprintln!("skipped: only an elevated process can make Administrators the owner");
        return;
    }
    assert_eq!(code, 0);
    let store = Store::open(root, vec![]).unwrap();
    store.save(&Record::fresh(bundle())).unwrap();
}
#[test]
fn harden_sets_only_three_full_control_aces_with_directory_inheritance() {
    let t = Temp::new();
    let root = t.0.join("root");
    record::private_dir(&root).unwrap();
    let file = root.join("file");
    std::fs::write(&file, b"test").unwrap();
    harden(&file, false).unwrap();
    let user = user().unwrap();
    let mut system = well_known_sid(22).unwrap();
    let mut admins = well_known_sid(26).unwrap();
    let sids = [
        user[0] as Ptr,
        system.as_mut_ptr().cast(),
        admins.as_mut_ptr().cast(),
    ];
    for (path, flags) in [(&root, 0x3), (&file, 0)] {
        let name = wide(path).unwrap();
        let mut dacl = ptr::null_mut();
        let mut descriptor = ptr::null_mut();
        assert_eq!(
            unsafe {
                GetNamedSecurityInfoW(
                    name.as_ptr(),
                    SE_FILE_OBJECT,
                    DACL_SECURITY_INFORMATION,
                    ptr::null_mut(),
                    ptr::null_mut(),
                    &mut dacl,
                    ptr::null_mut(),
                    &mut descriptor,
                )
            },
            0
        );
        let descriptor = Local(descriptor);
        assert!(!dacl.is_null());
        let mut control = 0;
        let mut revision = 0;
        assert_ne!(
            unsafe { GetSecurityDescriptorControl(descriptor.0, &mut control, &mut revision) },
            0
        );
        assert_ne!(control & 0x1000, 0);
        assert_eq!(unsafe { (*dacl).count }, 3);
        for (index, sid) in sids.iter().enumerate() {
            let mut ace = ptr::null_mut();
            assert_ne!(unsafe { GetAce(dacl, index as u32, &mut ace) }, 0);
            let header = unsafe { &*ace.cast::<AceHeader>() };
            assert_eq!(header.kind, 0);
            assert_eq!(header.flags, flags);
            assert_eq!(
                unsafe { *ace.cast::<u8>().add(4).cast::<u32>() },
                FULL_CONTROL
            );
            assert_ne!(unsafe { EqualSid(ace.cast::<u8>().add(8).cast(), *sid) }, 0);
        }
    }
}
#[test]
fn hardened_root_and_inherited_child_are_valid_after_store_reopen() {
    let t = Temp::new();
    let s = t.store();
    verify(&s.root, true).unwrap();
    let child = s.root.join("backups/child");
    std::fs::write(&child, b"test").unwrap();
    verify(&child, false).unwrap();
    let root = s.root.clone();
    drop(s);
    let s = Store::open(root, vec![]).unwrap();
    verify(&s.root, true).unwrap();
    verify(&child, false).unwrap();
}
#[test]
fn root_without_protection_is_refused_even_without_inherited_aces() {
    let t = Temp::new();
    // Replace the temporary parent's whole DACL with one non-inheritable user ACE.
    let user = user().unwrap();
    let size = std::mem::size_of::<Acl>() as u32 + 8 + unsafe { GetLengthSid(user[0] as Ptr) };
    let mut buffer = vec![0usize; (size as usize).div_ceil(std::mem::size_of::<usize>())];
    let parent_acl = buffer.as_mut_ptr().cast::<Acl>();
    assert_ne!(unsafe { InitializeAcl(parent_acl, size, 2) }, 0);
    assert_ne!(
        unsafe { AddAccessAllowedAce(parent_acl, 2, 0x1f01ff, user[0] as Ptr) },
        0
    );
    let mut parent_name = wide(&t.0).unwrap();
    assert_eq!(
        unsafe {
            SetNamedSecurityInfoW(
                parent_name.as_mut_ptr(),
                1,
                4 | 0x80000000,
                ptr::null_mut(),
                ptr::null_mut(),
                parent_acl,
                ptr::null_mut(),
            )
        },
        0
    );
    verify(&t.0, true).unwrap();
    let mut dacl = ptr::null_mut();
    let mut descriptor = ptr::null_mut();
    assert_eq!(
        unsafe {
            GetNamedSecurityInfoW(
                parent_name.as_ptr(),
                1,
                4,
                ptr::null_mut(),
                ptr::null_mut(),
                &mut dacl,
                ptr::null_mut(),
                &mut descriptor,
            )
        },
        0
    );
    let descriptor = Local(descriptor);
    assert!(!dacl.is_null());
    assert_eq!(unsafe { (*dacl).count }, 1);
    let mut ace = ptr::null_mut();
    assert_ne!(unsafe { GetAce(dacl, 0, &mut ace) }, 0);
    assert_eq!(unsafe { (*ace.cast::<AceHeader>()).flags } & 0x3, 0);
    drop(descriptor);

    let root = t.0.join("root");
    record::private_dir(&root).unwrap();
    let mut name = wide(&root).unwrap();
    let mut dacl = ptr::null_mut();
    let mut descriptor = ptr::null_mut();
    assert_eq!(
        unsafe {
            GetNamedSecurityInfoW(
                name.as_ptr(),
                1,
                4,
                ptr::null_mut(),
                ptr::null_mut(),
                &mut dacl,
                ptr::null_mut(),
                &mut descriptor,
            )
        },
        0
    );
    let descriptor = Local(descriptor);
    assert!(!dacl.is_null());
    // Preserve the explicit, full-control root ACL and only remove its protection.
    assert_eq!(
        unsafe {
            SetNamedSecurityInfoW(
                name.as_mut_ptr(),
                1,
                4 | 0x20000000,
                ptr::null_mut(),
                ptr::null_mut(),
                dacl,
                ptr::null_mut(),
            )
        },
        0
    );
    drop(descriptor);
    let mut checked = ptr::null_mut();
    let mut descriptor = ptr::null_mut();
    assert_eq!(
        unsafe {
            GetNamedSecurityInfoW(
                name.as_ptr(),
                1,
                4,
                ptr::null_mut(),
                ptr::null_mut(),
                &mut checked,
                ptr::null_mut(),
                &mut descriptor,
            )
        },
        0
    );
    let descriptor = Local(descriptor);
    let mut control = 0;
    let mut revision = 0;
    assert_ne!(
        unsafe { GetSecurityDescriptorControl(descriptor.0, &mut control, &mut revision) },
        0
    );
    assert_eq!(control & 0x1000, 0);
    assert!(!checked.is_null());
    for i in 0..unsafe { (*checked).count } as u32 {
        let mut ace = ptr::null_mut();
        assert_ne!(unsafe { GetAce(checked, i, &mut ace) }, 0);
        assert_eq!(unsafe { (*ace.cast::<AceHeader>()).flags } & 0x10, 0);
    }
    // All other child ACL rules pass; the root fails specifically on SE_DACL_PROTECTED.
    verify(&root, false).unwrap();
    let refusal = verify(&root, true).unwrap_err();
    assert!(refusal.contains("inherits permissions"), "{refusal}");
}
#[test]
fn explicit_everyone_ace_is_refused_on_root_and_child() {
    let t = Temp::new();
    let s = t.store();
    let child = s.root.join("backups/child");
    std::fs::write(&child, b"test").unwrap();
    for (path, root) in [(&s.root, true), (&child, false)] {
        let user = user().unwrap();
        let mut everyone = well_known_sid(1).unwrap(); // WinWorldSid
        let mut acl = allowed_acl(&[user[0] as Ptr, everyone.as_mut_ptr().cast()], 0).unwrap();
        let mut name = wide(path).unwrap();
        assert_eq!(
            unsafe {
                SetNamedSecurityInfoW(
                    name.as_mut_ptr(),
                    SE_FILE_OBJECT,
                    DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                    ptr::null_mut(),
                    ptr::null_mut(),
                    acl.as_mut_ptr().cast(),
                    ptr::null_mut(),
                )
            },
            0
        );
        let refusal = verify(path, root).unwrap_err();
        assert!(refusal.ends_with("/remove:g *S-1-1-0"), "{refusal}");
    }
}
#[test]
fn protected_owned_root_with_null_dacl_is_refused() {
    let t = Temp::new();
    let root = t.0.join("root");
    record::private_dir(&root).unwrap();
    let mut name = wide(&root).unwrap();
    assert_eq!(
        unsafe {
            SetNamedSecurityInfoW(
                name.as_mut_ptr(),
                1,
                4 | 0x80000000,
                ptr::null_mut(),
                ptr::null_mut(),
                ptr::null_mut(),
                ptr::null_mut(),
            )
        },
        0
    );
    assert_eq!(verify(&root, true).unwrap_err(), UNSAFE);
    harden(&root, true).unwrap();
}
