//! Transfer a login between the path-scoped macOS Keychain services.

use super::UNAVAILABLE;
use std::{ffi::c_void, ptr};

const ITEM_NOT_FOUND: i32 = -25300;
const GENERIC_PASSWORD: u32 = u32::from_be_bytes(*b"genp");
const SERVICE: u32 = u32::from_be_bytes(*b"svce");

#[repr(C)]
struct Attribute {
    tag: u32,
    length: u32,
    data: *const c_void,
}

#[repr(C)]
struct AttributeList {
    count: u32,
    attr: *mut Attribute,
}

#[link(name = "Security", kind = "framework")]
extern "C" {
    fn SecKeychainSearchCreateFromAttributes(
        keychains: *const c_void,
        item_class: u32,
        attributes: *const AttributeList,
        search: *mut *const c_void,
    ) -> i32;
    fn SecKeychainSearchCopyNext(search: *const c_void, item: *mut *const c_void) -> i32;
    fn SecKeychainItemModifyAttributesAndData(
        item: *const c_void,
        attributes: *const AttributeList,
        length: u32,
        data: *const c_void,
    ) -> i32;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFRelease(reference: *const c_void);
}

struct Retained(*const c_void);

impl Drop for Retained {
    fn drop(&mut self) {
        // SAFETY: Only successful calls returning retained references create this guard.
        unsafe { CFRelease(self.0) };
    }
}

fn service_attribute(service: &str) -> Result<Attribute, &'static str> {
    Ok(Attribute {
        tag: SERVICE,
        length: u32::try_from(service.len()).map_err(|_| UNAVAILABLE)?,
        data: service.as_ptr().cast(),
    })
}

fn item(service: &str) -> Result<Option<Retained>, &'static str> {
    let mut attr = service_attribute(service)?;
    let attributes = AttributeList {
        count: 1,
        attr: &mut attr,
    };
    let mut search = ptr::null();
    // SAFETY: `attributes` points to a live service string and `search` is
    // a writable out parameter. A null first argument uses the standard search list.
    if unsafe {
        SecKeychainSearchCreateFromAttributes(
            ptr::null(),
            GENERIC_PASSWORD,
            &attributes,
            &mut search,
        )
    } != 0
        || search.is_null()
    {
        return Err(UNAVAILABLE);
    }
    let search = Retained(search);
    let next = || {
        let mut found = ptr::null();
        // SAFETY: `search` is a retained search reference and `found` is writable.
        match unsafe { SecKeychainSearchCopyNext(search.0, &mut found) } {
            0 if !found.is_null() => Ok(Some(Retained(found))),
            ITEM_NOT_FOUND => Ok(None),
            _ => Err(UNAVAILABLE),
        }
    };
    let found = next()?;
    if found.is_some() && next()?.is_some() {
        return Err(UNAVAILABLE);
    }
    Ok(found)
}

/// Update an existing destination item, or rename the item created by the
/// CLI when the destination has none. Both operations preserve the item's
/// access controls. No password is passed to a subprocess or stored in argv.
/// A false result means both profiles use only file storage.
pub(super) fn install(
    pending_service: &str,
    pending_on_keychain: bool,
    target_service: &str,
    target_on_keychain: bool,
    bytes: &[u8],
) -> Result<bool, &'static str> {
    let pending = item(pending_service)?;
    let target = item(target_service)?;
    if pending.is_some() != pending_on_keychain || target.is_some() != target_on_keychain {
        // A read error or a concurrent login is not proof that a store is empty.
        return Err(UNAVAILABLE);
    }
    let mut target_service = service_attribute(target_service)?;
    let attributes = AttributeList {
        count: 1,
        attr: &mut target_service,
    };
    let (item, changes) = match (&pending, &target) {
        (_, Some(target)) => (target, ptr::null()),
        (Some(pending), None) => (pending, &attributes as *const AttributeList),
        (None, None) => return Ok(false),
    };
    let length = u32::try_from(bytes.len()).map_err(|_| UNAVAILABLE)?;
    // SAFETY: The item is retained and the attribute and password buffers
    // remain alive for the call. A null attribute list leaves attributes alone.
    if unsafe {
        SecKeychainItemModifyAttributesAndData(item.0, changes, length, bytes.as_ptr().cast())
    } != 0
    {
        return Err(UNAVAILABLE);
    }
    Ok(true)
}
