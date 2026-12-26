use std::rc::Rc;

use aes::cipher::{BlockCipherDecrypt, BlockCipherEncrypt, KeyInit};
use aes::{Aes128Enc, Aes256Dec};
use md5::Md5;
use sha2::{Digest, Sha256, Sha384, Sha512};

use super::object::{Dict, Error, Obj, Ref, Res, bytes_of};
use super::xref::Xref;

const CHUNK: usize = 512;
const PADDING: [u8; 32] = [
    0x28, 0xbf, 0x4e, 0x5e, 0x4e, 0x75, 0x8a, 0x41, 0x64, 0x00, 0x4e, 0x56, 0xff, 0xfa, 0x01, 0x08,
    0x2e, 0x2e, 0x00, 0xb6, 0xd0, 0x68, 0x3e, 0x80, 0x2f, 0x0c, 0xa9, 0xfe, 0x64, 0x53, 0x69, 0x7a,
];

#[derive(Clone)]
pub enum Cipher {
    Aes128([u8; 16]),
    Aes256([u8; 32]),
    None,
    Rc4(Vec<u8>),
}

/// Opens documents protected with an empty user password.
pub struct Encryption {
    algorithm: u32,
    key: Option<Vec<u8>>,
    filters: Option<Rc<Dict>>,
    streams: Obj,
    strings: Obj,
    embedded: Obj,
}

/// The ciphers of one indirect object.
pub struct Transform<'a> {
    encryption: &'a Encryption,
    object: Ref,
}

impl Cipher {
    pub fn decrypt_stream(&self, data: &[u8]) -> Vec<u8> {
        let last = data.len().saturating_sub(1) / CHUNK * CHUNK;
        self.decrypt(data, last)
    }

    pub fn decrypt_string(&self, data: &[u8]) -> Vec<u8> {
        self.decrypt(data, 0)
    }

    /// Padding is only removed when the last block starts in the final chunk.
    fn decrypt(&self, data: &[u8], last_chunk: usize) -> Vec<u8> {
        match self {
            Cipher::None => data.to_vec(),
            Cipher::Rc4(key) => rc4(key, data),
            Cipher::Aes128(key) => {
                let cipher = aes::Aes128Dec::new(key.into());
                cbc_decrypt(data, last_chunk, |block| {
                    cipher.decrypt_block(block.into());
                })
            }
            Cipher::Aes256(key) => {
                let cipher = Aes256Dec::new(key.into());
                cbc_decrypt(data, last_chunk, |block| {
                    cipher.decrypt_block(block.into());
                })
            }
        }
    }
}

impl Encryption {
    pub fn new(xref: &Xref, dict: &Dict, file_id: &[u16]) -> Res<Self> {
        if !xref.get(dict, "Filter")?.is_name("Standard") {
            return Err(Error::format("unknown encryption method"));
        }
        let algorithm = match xref.get(dict, "V")?.int() {
            Some(value) if [1.0, 2.0, 4.0, 5.0].contains(&value) => value as u32,
            _ => return Err(Error::format("unsupported encryption algorithm")),
        };
        let mut key_length = xref.get(dict, "Length")?;
        let filters = xref.get(dict, "CF")?;
        if !key_length.truthy() {
            if algorithm <= 3 {
                key_length = Obj::Num(40.0);
            } else if let (Obj::Dict(filters), Obj::Name(name)) =
                (&filters, xref.get(dict, "StmF")?)
            {
                filters.plain.set(true);
                let mut length = 128.0;
                if let Obj::Dict(handler) = xref.get(filters, &name)? {
                    let value = xref.get(&handler, "Length")?;
                    if value.truthy() {
                        length = value.num().unwrap_or(f64::NAN);
                    }
                }
                if length < 40.0 {
                    length *= 8.0;
                }
                key_length = Obj::Num(length);
            }
        }
        let key_length = match key_length.int() {
            Some(value) if value >= 40.0 && value % 8.0 == 0.0 => value as usize,
            _ => return Err(Error::format("invalid key length")),
        };
        let identity = Obj::Name(Rc::from("Identity"));
        let mut encryption = Self {
            algorithm,
            key: None,
            filters: None,
            streams: identity.clone(),
            strings: identity.clone(),
            embedded: identity.clone(),
        };
        if algorithm >= 4 {
            if let Obj::Dict(filters) = &filters {
                filters.plain.set(true);
                encryption.filters = Some(filters.clone());
            }
            let or = |value: Obj, other: &Obj| if value.truthy() { value } else { other.clone() };
            encryption.streams = or(xref.get(dict, "StmF")?, &identity);
            encryption.strings = or(xref.get(dict, "StrF")?, &identity);
            encryption.embedded = or(xref.get(dict, "EFF")?, &encryption.streams);
        }
        let text = |key: &str| -> Res<Vec<u8>> {
            match xref.get(dict, key)? {
                Obj::Str(value) => Ok(bytes_of(&value)),
                _ => Err(Error::other("Invalid argument for stringToBytes")),
            }
        };
        let (owner, user) = (text("O")?, text("U")?);
        let revision = xref.get(dict, "R")?.num().unwrap_or(0.0);
        let key = if algorithm == 5 {
            let user_encryption = text("UE")?;
            text("OE")?;
            text("Perms")?;
            user_key(revision, &user, &user_encryption)
        } else {
            let flags = xref.get(dict, "P")?.num().unwrap_or(0.0) as i64 as u32;
            let metadata =
                algorithm == 4 && !matches!(xref.get(dict, "EncryptMetadata")?, Obj::Bool(false));
            file_key(
                &bytes_of(file_id),
                &owner[..owner.len().min(32)],
                &user[..user.len().min(32)],
                flags,
                revision,
                key_length / 8,
                metadata,
            )
        };
        let Some(mut key) = key else {
            if algorithm >= 4
                && encryption.streams.is_name("Identity")
                && encryption.strings.is_name("Identity")
                && let (Some(filters), Some(name)) =
                    (&encryption.filters, encryption.embedded.name())
                && let Obj::Dict(filter) = xref.get(filters, name)?
                && xref.get(&filter, "AuthEvent")?.is_name("EFOpen")
            {
                return Ok(encryption);
            }
            return Err(Error::other("No password given"));
        };
        if algorithm == 4 && key.len() < 16 {
            key.resize(16, 0);
        }
        encryption.key = Some(key);
        Ok(encryption)
    }

    pub fn transform(&self, object: Ref) -> Transform<'_> {
        Transform {
            encryption: self,
            object,
        }
    }

    fn cipher(&self, xref: &Xref, filter: &Obj, object: Ref) -> Res<Cipher> {
        if self.algorithm < 4 {
            let key = self.key.as_deref().unwrap_or_default();
            return Ok(Cipher::Rc4(object_key(object, key, false)));
        }
        let Some(name) = filter.name() else {
            return Err(Error::format("Invalid crypt filter name."));
        };
        let mut method = Obj::Undefined;
        if let Some(filters) = &self.filters
            && let Obj::Dict(filter) = xref.get(filters, name)?
        {
            method = xref.get(&filter, "CFM")?;
        }
        if !method.truthy() || method.is_name("None") {
            return Ok(Cipher::None);
        }
        let Some(key) = &self.key else {
            return Err(Error::other("No password given"));
        };
        if self.algorithm == 5 || method.is_name("AESV3") {
            return Ok(Cipher::Aes256(sized(key)));
        }
        if method.is_name("V2") {
            return Ok(Cipher::Rc4(object_key(object, key, false)));
        }
        if method.is_name("AESV2") {
            return Ok(Cipher::Aes128(sized(&object_key(object, key, true))));
        }
        Err(Error::format("Unknown crypto method"))
    }
}

impl Transform<'_> {
    pub fn stream(&self, xref: &Xref, dict: &Dict, filter: Option<&Obj>) -> Res<Cipher> {
        let encryption = self.encryption;
        let filter = match filter {
            Some(filter) => filter,
            None if encryption.algorithm >= 4
                && xref.get(dict, "Type")?.is_name("EmbeddedFile") =>
            {
                &encryption.embedded
            }
            None => &encryption.streams,
        };
        encryption.cipher(xref, filter, self.object)
    }

    pub fn string(&self, xref: &Xref) -> Res<Cipher> {
        self.encryption
            .cipher(xref, &self.encryption.strings, self.object)
    }
}

fn cbc_decrypt(data: &[u8], last_chunk: usize, decrypt: impl Fn(&mut [u8; 16])) -> Vec<u8> {
    let (blocks, _) = data.as_chunks::<16>();
    let Some((first, rest)) = blocks.split_first() else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(data.len());
    let mut previous = first;
    for block in rest {
        let mut plain = *block;
        decrypt(&mut plain);
        for (byte, mask) in plain.iter_mut().zip(previous) {
            *byte ^= mask;
        }
        out.extend(plain);
        previous = block;
    }
    if rest.is_empty() || blocks.len() * 16 <= last_chunk {
        return out;
    }
    let pad = usize::from(out[out.len() - 1]);
    if pad <= 16
        && out[out.len() - pad..]
            .iter()
            .all(|byte| usize::from(*byte) == pad)
    {
        out.truncate(out.len() - pad);
    }
    out
}

fn file_key(
    file_id: &[u8],
    owner: &[u8],
    user: &[u8],
    flags: u32,
    revision: f64,
    key_bytes: usize,
    metadata: bool,
) -> Option<Vec<u8>> {
    let mut input = PADDING.to_vec();
    input.extend(owner);
    input.extend(flags.to_le_bytes());
    input.extend(file_id);
    if revision >= 4.0 && !metadata {
        input.extend([0xff; 4]);
    }
    let mut hash = Md5::digest(&input);
    let key_bytes = key_bytes.min(16);
    if revision >= 3.0 {
        for _ in 0..50 {
            hash = Md5::digest(&hash[..key_bytes]);
        }
    }
    let key = hash[..key_bytes].to_vec();
    let check = if revision >= 3.0 {
        let mut input = PADDING.to_vec();
        input.extend(file_id);
        let mut check = rc4(&key, &Md5::digest(&input));
        for round in 1..=19 {
            let derived: Vec<u8> = key.iter().map(|byte| byte ^ round).collect();
            check = rc4(&derived, &check);
        }
        check
    } else {
        rc4(&key, &PADDING)
    };
    user.starts_with(&check).then_some(key)
}

/// Algorithm 2.B of ISO 32000-2 for an empty password.
fn hardened_hash(input: &[u8]) -> [u8; 32] {
    let mut key = Sha256::digest(input).to_vec();
    let mut round = 0;
    loop {
        let mut data = key.repeat(64);
        let cipher = Aes128Enc::new_from_slice(&key[..16]).expect("a 16 byte key");
        let mut previous: [u8; 16] = sized(&key[16..32]);
        for block in data.as_chunks_mut::<16>().0 {
            for (byte, mask) in block.iter_mut().zip(previous) {
                *byte ^= mask;
            }
            cipher.encrypt_block(block.into());
            previous = *block;
        }
        let sum: u32 = data[..16].iter().map(|byte| u32::from(*byte)).sum();
        key = match sum % 3 {
            0 => Sha256::digest(&data).to_vec(),
            1 => Sha384::digest(&data).to_vec(),
            _ => Sha512::digest(&data).to_vec(),
        };
        round += 1;
        if round >= 64 && i32::from(data[data.len() - 1]) <= round - 32 {
            return sized(&key);
        }
    }
}

fn object_key(object: Ref, key: &[u8], aes: bool) -> Vec<u8> {
    let mut input = key.to_vec();
    input.extend(&object.num.to_le_bytes()[..3]);
    input.extend(&object.generation.to_le_bytes()[..2]);
    if aes {
        input.extend(b"sAlT");
    }
    Md5::digest(&input)[..(key.len() + 5).min(16)].to_vec()
}

fn rc4(key: &[u8], data: &[u8]) -> Vec<u8> {
    if key.is_empty() {
        return data.to_vec();
    }
    let mut state: [u8; 256] = std::array::from_fn(|index| index as u8);
    let mut j = 0u8;
    for i in 0..256 {
        j = j.wrapping_add(state[i]).wrapping_add(key[i % key.len()]);
        state.swap(i, usize::from(j));
    }
    let (mut a, mut b) = (0u8, 0u8);
    data.iter()
        .map(|byte| {
            a = a.wrapping_add(1);
            b = b.wrapping_add(state[usize::from(a)]);
            state.swap(usize::from(a), usize::from(b));
            let index = state[usize::from(a)].wrapping_add(state[usize::from(b)]);
            byte ^ state[usize::from(index)]
        })
        .collect()
}

/// Cuts a key to the wanted size, or pads it with zeros.
fn sized<const N: usize>(key: &[u8]) -> [u8; N] {
    std::array::from_fn(|index| key.get(index).copied().unwrap_or(0))
}

fn user_key(revision: f64, user: &[u8], encrypted: &[u8]) -> Option<Vec<u8>> {
    let hash = |salt: &[u8]| -> [u8; 32] {
        if revision == 6.0 {
            hardened_hash(salt)
        } else {
            sized(&Sha256::digest(salt))
        }
    };
    let part = |from: usize, to: usize| &user[from.min(user.len())..to.min(user.len())];
    if hash(part(32, 40)) != part(0, 32) {
        return None;
    }
    let cipher = Aes256Dec::new(&hash(part(40, 48)).into());
    let mut previous = [0; 16];
    let mut key = Vec::with_capacity(32);
    for block in encrypted.as_chunks::<16>().0 {
        let mut plain = *block;
        cipher.decrypt_block((&mut plain).into());
        key.extend(plain.iter().zip(previous).map(|(byte, mask)| byte ^ mask));
        previous = *block;
    }
    Some(key)
}
