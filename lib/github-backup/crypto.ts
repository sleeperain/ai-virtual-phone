import { base64ToBytes, bytesToBase64 } from "./client";

/**
 * 备份内容加密（WebCrypto，无第三方依赖）。
 *
 * 目的：即使 GitHub 仓库泄露（误设为 Public、截图、协作者、账号被盗），
 * 里面躺着的也只是密文。口令不落盘到任何远端，只有用户自己知道。
 *
 * 算法选择：
 *  - AES-GCM 256：认证加密，密文被篡改会直接解密失败，不会悄悄返回脏数据；
 *  - PBKDF2-SHA256：把口令派生为密钥，迭代次数按 OWASP 建议取 21 万次。
 *
 * 格式：每个对象 = iv(12 字节) || 密文。GCM 的认证标签附在密文末尾。
 *
 * ⚠️ 密钥（salt）必须**跨备份稳定**：对象按明文哈希命名并在多份备份之间复用，
 * 若每次备份都换 salt，旧对象就会用新密钥解不开。所以 salt 在开启加密时生成
 * 一次、存在本机配置里，并随每份备份的清单一起写进仓库——换设备恢复时，
 * 新设备没有本地配置，只能从清单里取 salt 才能派生出同一把密钥。
 */

export const PBKDF2_ITERATIONS = 210_000;
const SALT_BYTES = 16;
const IV_BYTES = 12;

export type BackupCipher = {
  /** 派生后的会话密钥，一次备份/恢复只派生一次。 */
  key: CryptoKey;
  salt: string;
  iterations: number;
};

export type ManifestEncryption = {
  algo: "AES-GCM";
  kdf: "PBKDF2-SHA256";
  /** base64 编码的 16 字节 salt，跨备份固定。 */
  salt: string;
  iterations: number;
};

function subtle(): SubtleCrypto {
  const cryptoObj = typeof globalThis !== "undefined" ? globalThis.crypto : undefined;
  if (!cryptoObj?.subtle) {
    // crypto.subtle 只在安全上下文可用：HTTPS 或 localhost。
    throw new Error("当前页面不是 HTTPS 环境，浏览器不提供加密能力，无法使用备份加密。");
  }
  return cryptoObj.subtle;
}

export function isEncryptionSupported(): boolean {
  return typeof globalThis !== "undefined" && Boolean(globalThis.crypto?.subtle);
}

/** 生成一个新的 salt（开启加密时调用一次，之后固定不变）。 */
export function createEncryptionSalt(): string {
  const salt = new Uint8Array(SALT_BYTES);
  const cryptoObj = globalThis.crypto;
  if (cryptoObj?.getRandomValues) {
    cryptoObj.getRandomValues(salt);
  } else {
    // 没有 CSPRNG 的环境（极老浏览器/非安全上下文）不是加密场景，
    // 但也不能留一串 0 被当成有效 salt。
    for (let i = 0; i < salt.length; i += 1) salt[i] = Math.floor(Math.random() * 256);
  }
  return bytesToBase64(salt);
}

async function deriveKey(passphrase: string, saltBase64: string, iterations: number): Promise<CryptoKey> {
  const enc = new TextEncoder();
  const baseKey = await subtle().importKey("raw", enc.encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return subtle().deriveKey(
    { name: "PBKDF2", salt: base64ToBytes(saltBase64) as unknown as BufferSource, iterations, hash: "SHA-256" },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** 由口令派生会话密钥。同一 salt + 同一口令恒得同一把密钥。 */
export async function createCipher(passphrase: string, saltBase64: string, iterations = PBKDF2_ITERATIONS): Promise<BackupCipher> {
  if (!passphrase) throw new Error("备份加密已开启，但没有填写口令。");
  if (!saltBase64) throw new Error("备份加密缺少 salt，请关闭加密后重新开启以生成新的 salt。");
  const key = await deriveKey(passphrase, saltBase64, iterations);
  return { key, salt: saltBase64, iterations };
}

export function cipherDescriptor(cipher: BackupCipher): ManifestEncryption {
  return { algo: "AES-GCM", kdf: "PBKDF2-SHA256", salt: cipher.salt, iterations: cipher.iterations };
}

/** 加密一段字节：输出 iv || 密文。 */
export async function encryptBytes(cipher: BackupCipher, plain: Uint8Array): Promise<Uint8Array> {
  const iv = new Uint8Array(IV_BYTES);
  globalThis.crypto.getRandomValues(iv);
  const ciphertext = await subtle().encrypt(
    { name: "AES-GCM", iv: iv as unknown as BufferSource },
    cipher.key,
    plain as unknown as BufferSource,
  );
  const out = new Uint8Array(IV_BYTES + ciphertext.byteLength);
  out.set(iv, 0);
  out.set(new Uint8Array(ciphertext), IV_BYTES);
  return out;
}

/** 解密一段字节。口令不对或内容被篡改都会抛错（GCM 认证失败）。 */
export async function decryptBytes(cipher: BackupCipher, data: Uint8Array): Promise<Uint8Array> {
  if (data.length <= IV_BYTES) throw new Error("密文长度异常，可能已损坏。");
  const iv = data.subarray(0, IV_BYTES);
  const ciphertext = data.subarray(IV_BYTES);
  try {
    const plain = await subtle().decrypt(
      { name: "AES-GCM", iv: iv as unknown as BufferSource },
      cipher.key,
      ciphertext as unknown as BufferSource,
    );
    return new Uint8Array(plain);
  } catch {
    throw new Error("解密失败：口令不正确，或该备份已被篡改。");
  }
}
