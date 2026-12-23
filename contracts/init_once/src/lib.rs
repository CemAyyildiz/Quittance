//! `init_once` is a minimal Soroban contract that records an administrator
//! during deployment and prevents the initializer from being called again.
//!
//! The `__constructor(admin)` function stores the supplied admin address and
//! an initialization marker in instance storage. The read-only `admin()` and
//! `is_initialized()` functions expose those values. A second constructor
//! call panics with `already initialized`; there is no public method to change
//! the administrator after deployment.

#![no_std]
use soroban_sdk::{contract, contractimpl, symbol_short, Address, Env, Symbol};

const INITIALIZED: Symbol = symbol_short!("INIT");
const ADMIN: Symbol = symbol_short!("ADMIN");

#[contract]
pub struct InitOnce;

#[contractimpl]
impl InitOnce {
    pub fn __constructor(env: Env, admin: Address) {
        if env.storage().instance().has(&INITIALIZED) {
            panic!("already initialized");
        }
        env.storage().instance().set(&INITIALIZED, &true);
        env.storage().instance().set(&ADMIN, &admin);
    }

    pub fn admin(env: Env) -> Address {
        env.storage().instance().get(&ADMIN).unwrap()
    }

    pub fn is_initialized(env: Env) -> bool {
        env.storage().instance().has(&INITIALIZED)
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{testutils::Address as _, Env};

    #[test]
    fn test_first_init_succeeds() {
        let env = Env::default();
        let admin = Address::generate(&env);
        let contract_id = env.register(InitOnce, (&admin,));
        let client = InitOnceClient::new(&env, &contract_id);

        assert!(client.is_initialized());
        assert_eq!(client.admin(), admin);
    }

    #[test]
    fn test_constructor_is_scoped_to_each_deployment() {
        let env = Env::default();
        let admin_a = Address::generate(&env);
        let admin_b = Address::generate(&env);
        let contract_a = env.register(InitOnce, (&admin_a,));
        let contract_b = env.register(InitOnce, (&admin_b,));
        let client_a = InitOnceClient::new(&env, &contract_a);
        let client_b = InitOnceClient::new(&env, &contract_b);

        assert!(client_a.is_initialized());
        assert!(client_b.is_initialized());
        assert_eq!(client_a.admin(), admin_a);
        assert_eq!(client_b.admin(), admin_b);
    }
}
