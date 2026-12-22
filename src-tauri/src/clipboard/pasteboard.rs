// Raster image UTIs that AppKit/ImageIO can vend as `NSPasteboardTypeTIFF` (which `arboard` reads).
// Includes modern UTIs, the legacy AppKit pasteboard type names, and `public.image*`; plain text,
// URLs, Finder file copies, HTML, and PDF never match.
#[cfg(any(target_os = "macos", test))]
const IMAGE_UTIS: [&str; 10] = [
    "public.png",
    "public.tiff",
    "public.jpeg",
    "public.heic",
    "public.heif",
    "com.compuserve.gif",
    "com.microsoft.bmp",
    "org.webmproject.webp",
    "public.avif",
    "com.apple.icns",
];
#[cfg(any(target_os = "macos", test))]
const LEGACY_IMAGE_TYPES: [&str; 2] = ["NSTIFFPboardType", "Apple PNG pasteboard type"];

#[cfg(any(target_os = "macos", test))]
pub(super) fn has_image_uti<'a>(types: impl IntoIterator<Item = &'a str>) -> bool {
    types.into_iter().any(|kind| {
        IMAGE_UTIS.contains(&kind)
            || LEGACY_IMAGE_TYPES.contains(&kind)
            || kind == "public.image"
            || kind.starts_with("public.image.")
    })
}

// Metadata-only preflight before `arboard::Clipboard::get_image()`: requesting TIFF data for a
// pasteboard without image types forces AppKit/ImageIO conversion and can crash (arboard#256).
#[cfg(target_os = "macos")]
pub(super) fn general_pasteboard_has_image() -> bool {
    use std::ffi::c_void;

    use objc2_app_kit::NSPasteboard;

    #[link(name = "objc")]
    extern "C" {
        fn objc_autoreleasePoolPush() -> *mut c_void;
        fn objc_autoreleasePoolPop(pool: *mut c_void);
    }

    // Tokio blocking threads have no `@autoreleasepool`; wrap AppKit calls like `arboard` does.
    // SAFETY: balanced push/pop on the current thread around the pasteboard metadata read.
    unsafe {
        let pool = objc_autoreleasePoolPush();
        let pasteboard = NSPasteboard::generalPasteboard();
        let result = pasteboard.types().is_some_and(|types| {
            let names: Vec<String> = types.iter().map(|kind| kind.to_string()).collect();
            has_image_uti(names.iter().map(String::as_str))
        });
        objc_autoreleasePoolPop(pool);
        result
    }
}

#[cfg(not(target_os = "macos"))]
pub(super) fn general_pasteboard_has_image() -> bool {
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_raster_image_utis_and_rejects_non_image_types() {
        for accepted in [
            ["public.utf8-plain-text", "public.png"].as_slice(),
            &["public.tiff"],
            &["NSTIFFPboardType"],
            &["Apple PNG pasteboard type"],
            &["public.jpeg"],
            &["public.image"],
            &["public.image.custom"],
            &["org.webmproject.webp"],
        ] {
            assert!(has_image_uti(accepted.iter().copied()), "{accepted:?}");
        }
        assert!(!has_image_uti([]));
        assert!(!has_image_uti([
            "public.utf8-plain-text",
            "public.file-url",
            "NSFilenamesPboardType",
            "public.url",
            "public.html",
            "com.adobe.pdf",
        ]));
    }
}
