//! GUI session Origin + per-session CSRF token validation (`src/server/gui-session.ts`).

use hyper::Method;
use hyper::header::{HeaderMap, ORIGIN};

use crate::auth::origin::single_header_str;
use crate::secret::constant_time_eq_bytes;

pub const HEADER_GUI_ORIGIN: &str = "x-opencodex-gui-origin";
pub const HEADER_CSRF_TOKEN: &str = "x-opencodex-csrf-token";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GuiCsrfError {
    BrowserOriginMismatch,
    MissingOrInvalidCsrf,
}

/// Validates GUI browser origin binding on all methods and strict `Origin` +
/// constant-time `x-opencodex-csrf-token` on non-GET/HEAD methods.
pub fn validate_gui_session_csrf(
    method: &Method,
    headers: &HeaderMap,
    expected_browser_origin: &str,
    expected_csrf_token: &str,
) -> Result<(), GuiCsrfError> {
    let claimed = single_header_str(headers, HEADER_GUI_ORIGIN)
        .map_err(|_| GuiCsrfError::BrowserOriginMismatch)?;
    let origin = single_header_str(headers, ORIGIN.as_str())
        .map_err(|_| GuiCsrfError::BrowserOriginMismatch)?;
    let safe_method = *method == Method::GET || *method == Method::HEAD;

    if claimed != Some(expected_browser_origin) {
        return Err(GuiCsrfError::BrowserOriginMismatch);
    }
    if let Some(o) = origin
        && o != expected_browser_origin
    {
        return Err(GuiCsrfError::BrowserOriginMismatch);
    }
    if !safe_method {
        if origin != Some(expected_browser_origin) {
            return Err(GuiCsrfError::BrowserOriginMismatch);
        }
        let csrf = single_header_str(headers, HEADER_CSRF_TOKEN)
            .map_err(|_| GuiCsrfError::MissingOrInvalidCsrf)?
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or(GuiCsrfError::MissingOrInvalidCsrf)?;
        if !constant_time_eq_bytes(csrf.as_bytes(), expected_csrf_token.as_bytes()) {
            return Err(GuiCsrfError::MissingOrInvalidCsrf);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use hyper::header::ORIGIN;
    use hyper::{HeaderMap, Method};

    use super::{GuiCsrfError, HEADER_CSRF_TOKEN, HEADER_GUI_ORIGIN, validate_gui_session_csrf};

    #[test]
    fn enforces_gui_origin_and_strict_csrf_on_mutations() {
        let origin = "http://127.0.0.1:10100";
        let csrf = "csrf_secret_value_123456";

        let mut get_headers = HeaderMap::new();
        get_headers.insert(HEADER_GUI_ORIGIN, origin.parse().unwrap());
        assert_eq!(
            validate_gui_session_csrf(&Method::GET, &get_headers, origin, csrf),
            Ok(())
        );
        assert_eq!(
            validate_gui_session_csrf(&Method::HEAD, &get_headers, origin, csrf),
            Ok(())
        );

        // Mutation without Origin is rejected.
        let mut post_no_origin = get_headers.clone();
        post_no_origin.insert(HEADER_CSRF_TOKEN, csrf.parse().unwrap());
        assert_eq!(
            validate_gui_session_csrf(&Method::POST, &post_no_origin, origin, csrf),
            Err(GuiCsrfError::BrowserOriginMismatch)
        );

        // Mutation with Origin but without CSRF is rejected.
        let mut post_no_csrf = get_headers.clone();
        post_no_csrf.insert(ORIGIN, origin.parse().unwrap());
        assert_eq!(
            validate_gui_session_csrf(&Method::POST, &post_no_csrf, origin, csrf),
            Err(GuiCsrfError::MissingOrInvalidCsrf)
        );

        // Mutation with wrong CSRF is rejected.
        let mut post_bad_csrf = post_no_csrf.clone();
        post_bad_csrf.insert(HEADER_CSRF_TOKEN, "wrong".parse().unwrap());
        assert_eq!(
            validate_gui_session_csrf(&Method::POST, &post_bad_csrf, origin, csrf),
            Err(GuiCsrfError::MissingOrInvalidCsrf)
        );

        // Mutation with matching Origin + GUI-Origin + CSRF succeeds.
        let mut post_ok = post_no_csrf;
        post_ok.insert(HEADER_CSRF_TOKEN, csrf.parse().unwrap());
        assert_eq!(
            validate_gui_session_csrf(&Method::POST, &post_ok, origin, csrf),
            Ok(())
        );
    }
}
