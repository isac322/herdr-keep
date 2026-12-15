use russh::keys::ssh_encoding::Encode;
use russh::keys::ssh_key::{
    Signature,
    public::{EcdsaPublicKey, KeyData},
};
use russh::keys::{Algorithm, EcdsaCurve, PublicKey, decode_secret_key};

use crate::CoreError;

pub(crate) const DEVICE_KEY_ALGORITHM: Algorithm = Algorithm::Ecdsa {
    curve: EcdsaCurve::NistP256,
};

/// The platform owns the private key. `sign` returns a DER-encoded ECDSA signature.
#[uniffi::export(rust, foreign)]
pub trait KeySigner: Send + Sync {
    fn public_key_openssh(&self) -> Result<String, CoreError>;
    fn sign(&self, data: Vec<u8>) -> Result<Vec<u8>, CoreError>;
}

/// Put the Android Keystore's uncompressed SEC1 point in an OpenSSH public key.
#[uniffi::export]
pub fn encode_device_public_key(point: Vec<u8>, comment: String) -> Result<String, CoreError> {
    if point.len() != 65 || point[0] != 4 {
        return Err(CoreError::other("expected an uncompressed ECDSA P-256 point"));
    }
    let key = EcdsaPublicKey::from_sec1_bytes(&point).map_err(CoreError::other)?;
    PublicKey::new(KeyData::Ecdsa(key), comment)
        .to_openssh()
        .map_err(CoreError::other)
}

/// Read the public part of a pre-upgrade software key, for migration only.
#[uniffi::export]
pub fn legacy_public_key_of(private_openssh: String) -> Result<String, CoreError> {
    let key = decode_secret_key(&private_openssh, None).map_err(CoreError::other)?;
    key.public_key().to_openssh().map_err(CoreError::other)
}

/// Parse one canonical, positive P-256 DER INTEGER. Its content is also an SSH mpint.
fn der_scalar(input: &[u8]) -> Option<(&[u8], &[u8])> {
    let [0x02, len, bytes @ ..] = input else {
        return None;
    };
    let (scalar, rest) = bytes.split_at_checked(usize::from(*len))?;
    let (&head, tail) = scalar.split_first()?;
    if scalar.len() > 33
        || head & 0x80 != 0
        || (scalar.len() == 33 && head != 0)
        || (head == 0 && tail.first().is_none_or(|b| b & 0x80 == 0))
    {
        return None;
    }
    Some((scalar, rest))
}

fn der_components(der: &[u8]) -> Option<(&[u8], &[u8])> {
    let [0x30, len, body @ ..] = der else {
        return None;
    };
    // Two P-256 INTEGERs always fit in a short-form DER sequence.
    if usize::from(*len) != body.len() || *len > 70 {
        return None;
    }
    let (r, tail) = der_scalar(body)?;
    let (s, rest) = der_scalar(tail)?;
    rest.is_empty().then_some((r, s))
}

pub(crate) fn append_device_signature(payload: &mut Vec<u8>, der: &[u8]) -> Result<(), CoreError> {
    let (r, s) =
        der_components(der).ok_or_else(|| CoreError::other("invalid ECDSA P-256 signature"))?;
    let mut components = Vec::with_capacity(8 + r.len() + s.len());
    r.encode(&mut components).map_err(CoreError::other)?;
    s.encode(&mut components).map_err(CoreError::other)?;
    Signature::new(DEVICE_KEY_ALGORITHM, components)
        .map_err(CoreError::other)?
        .encode_prefixed(payload)
        .map_err(CoreError::other)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_p256_base_point_as_openssh_key() {
        // SEC 2's P-256 generator point.
        let point = [
            0x04, 0x6b, 0x17, 0xd1, 0xf2, 0xe1, 0x2c, 0x42, 0x47, 0xf8, 0xbc, 0xe6, 0xe5, 0x63,
            0xa4, 0x40, 0xf2, 0x77, 0x03, 0x7d, 0x81, 0x2d, 0xeb, 0x33, 0xa0, 0xf4, 0xa1, 0x39,
            0x45, 0xd8, 0x98, 0xc2, 0x96, 0x4f, 0xe3, 0x42, 0xe2, 0xfe, 0x1a, 0x7f, 0x9b, 0x8e,
            0xe7, 0xeb, 0x4a, 0x7c, 0x0f, 0x9e, 0x16, 0x2b, 0xce, 0x33, 0x57, 0x6b, 0x31, 0x5e,
            0xce, 0xcb, 0xb6, 0x40, 0x68, 0x37, 0xbf, 0x51, 0xf5,
        ];
        assert_eq!(
            encode_device_public_key(point.to_vec(), "keep-android@Phone".into()).unwrap(),
            concat!(
                "ecdsa-sha2-nistp256 ",
                "AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBGsX0fLhLEJH+Lzm5WOkQPJ3A32BLeszoPShOUXYmMKWT+NC4v4af5uO5+tKfA+eFivOM1drMV7Oy7ZAaDe/UfU= ",
                "keep-android@Phone",
            )
        );
    }

    #[test]
    fn appends_ssh_signature_with_positive_mpints() {
        let mut payload = b"auth data".to_vec();
        // r=128 needs a sign byte; s=1 does not.
        let der = [0x30, 7, 2, 2, 0, 0x80, 2, 1, 1];
        append_device_signature(&mut payload, &der).unwrap();
        assert_eq!(
            payload.as_slice(),
            b"auth data\0\0\0\x26\0\0\0\x13ecdsa-sha2-nistp256\0\0\0\x0b\0\0\0\x02\0\x80\0\0\0\x01\x01"
        );
    }

    #[test]
    fn rejects_negative_overpadded_and_truncated_der() {
        for der in [
            [0x30, 7, 2, 1, 0x80, 2, 2, 0, 0x81],
            [0x30, 7, 2, 2, 0, 0x01, 2, 1, 1],
            [0x30, 7, 2, 2, 0, 0x80, 2, 2, 1],
        ] {
            assert!(append_device_signature(&mut Vec::new(), &der).is_err());
        }
    }
}
