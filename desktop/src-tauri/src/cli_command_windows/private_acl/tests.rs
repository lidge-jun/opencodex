use super::*;
use crate::cli_command_record::{self as record, tests::Temp, Store};
#[link(name = "advapi32")]
unsafe extern "system" {
    fn AddAccessAllowedAce(acl: *mut Acl, revision: u32, mask: u32, sid: Ptr) -> i32;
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
    assert_eq!(verify(&root, true).unwrap_err(), UNSAFE);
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
        assert_eq!(verify(path, root).unwrap_err(), UNSAFE);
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
