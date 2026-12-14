use russh::keys::ssh_key::{LineEnding, private::Ed25519Keypair};
use russh::keys::{PrivateKey, decode_secret_key};

use crate::CoreError;

#[derive(uniffi::Record)]
pub struct KeyPair {
    /// OpenSSH private key PEM. The app stores it encrypted with an Android Keystore key.
    pub private_openssh: String,
    /// `ssh-ed25519 AAAA… comment`, ready for `authorized_keys`.
    pub public_openssh: String,
}

/// Generate a fresh Ed25519 key for this phone.
#[uniffi::export]
pub fn generate_ed25519_key(comment: String) -> Result<KeyPair, CoreError> {
    let mut seed = [0u8; 32];
    getrandom::fill(&mut seed).map_err(CoreError::other)?;
    let mut key = PrivateKey::from(Ed25519Keypair::from_seed(&seed));
    seed.fill(0);
    key.set_comment(comment);
    let private_openssh = key
        .to_openssh(LineEnding::LF)
        .map_err(CoreError::other)?
        .to_string();
    let public_openssh = key.public_key().to_openssh().map_err(CoreError::other)?;
    Ok(KeyPair {
        private_openssh,
        public_openssh,
    })
}

/// The `authorized_keys` line for a stored private key.
#[uniffi::export]
pub fn public_key_of(private_openssh: String) -> Result<String, CoreError> {
    let key = decode_secret_key(&private_openssh, None).map_err(CoreError::other)?;
    key.public_key().to_openssh().map_err(CoreError::other)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generated_key_round_trips() {
        let kp = generate_ed25519_key("phone".into()).unwrap();
        assert!(kp.public_openssh.starts_with("ssh-ed25519 "));
        assert!(kp.public_openssh.ends_with(" phone"));
        assert_eq!(
            public_key_of(kp.private_openssh).unwrap(),
            kp.public_openssh
        );
    }
}
