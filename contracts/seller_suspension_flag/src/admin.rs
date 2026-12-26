use admin_control::AdminError;
use soroban_sdk::{panic_with_error, Env};

/// Require the current admin through the shared admin control rlib.
pub(crate) fn require(env: &Env) -> Result<(), AdminError> {
    admin_control::require_admin(env).map(|_| ())
}

/// Require admin and abort with the dedicated admin error when it fails.
pub(crate) fn require_or_panic(env: &Env) {
    if let Err(error) = require(env) {
        panic_with_error!(env, error);
    }
}
