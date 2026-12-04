import { createPrivateKey, type KeyObject, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';

import type * as Forge from 'node-forge';

import { loadNodeForge, type NodeForge } from './node-forge';

export const CLIENT_CERTIFICATE_PATH_SETTING = 'clientCertificatePath (CLIENT_CERTIFICATE_PATH)';
export const CLIENT_CERTIFICATE_BASE64_SETTING = 'clientCertificateBase64 (CLIENT_CERTIFICATE_BASE64)';
const CLIENT_CERTIFICATE_PASSWORD_SETTING = 'clientCertificatePassword (CLIENT_CERTIFICATE_PASSWORD)';

const ENCRYPTED_KEY_WITHOUT_PASSWORD = `the private key is encrypted. Set ${CLIENT_CERTIFICATE_PASSWORD_SETTING}`;
const WRONG_PASSWORD = 'the password is wrong or the file is damaged';
const NOT_RSA = 'the certificate must use an RSA key; Microsoft Entra ID supports only RSA';

const PEM_BLOCK = /-----BEGIN ([A-Z0-9 ]+)-----[\s\S]*?-----END \1-----/g;
const PEM_PRIVATE_KEY_LABELS = ['PRIVATE KEY', 'ENCRYPTED PRIVATE KEY', 'RSA PRIVATE KEY'];
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

// How forge reports a PKCS#12 file it couldn't open with the password it was given.
const PKCS12_PASSWORD_ERROR = /MAC could not be verified|wrong password|invalid password|failed to decrypt/i;

export type ClientCertificateSource = {
  readonly clientCertificatePath?: string;
  readonly clientCertificateBase64?: string;
  readonly clientCertificatePassword?: string;
};

/**
 * A certificate for the SharePoint tokens the file download helpers send.
 * Never used for the bot's other tokens.
 */
export type ClientCertificateCredentials = ClientCertificateSource & {
  readonly clientId: string;
  readonly tenantId?: string;
  /** Send the certificate chain (x5c) with each token request. */
  readonly sendX5C?: boolean;
};

/** A certificate and its private key, as MSAL takes them. */
export type LoadedClientCertificate = {
  /** SHA-1 thumbprint in uppercase hex, as the Azure portal shows it. */
  readonly thumbprint: string;
  readonly thumbprintSha256: string;
  /** The private key as unencrypted PKCS#8 PEM. */
  readonly privateKey: string;
  /** The certificate, then each issuer in its chain, as PEM. */
  readonly x5c: string;
  /** The format it was read from. A base64 value is always a PFX. */
  readonly format: 'pem' | 'pfx';
};

/**
 * Reads the certificate and its private key from a PEM or PFX (PKCS#12) file,
 * or from a base64-encoded PFX. The path wins when both are set. A PFX needs
 * the optional node-forge package; a PEM file doesn't load it.
 *
 * Throws an error saying what's wrong, without the password or the key.
 */
export function loadClientCertificate(source: ClientCertificateSource): LoadedClientCertificate {
  // Not enumerable, so logging, inspecting or serializing the certificate doesn't print the key.
  return Object.defineProperty(readClientCertificate(source), 'privateKey', { enumerable: false });
}

function readClientCertificate(source: ClientCertificateSource): LoadedClientCertificate {
  const { clientCertificatePath, clientCertificateBase64, clientCertificatePassword } = source;

  if (clientCertificatePath) {
    const content = readCertificateFile(clientCertificatePath);
    return content.includes('-----BEGIN')
      ? { ...fromPem(content.toString('utf8'), clientCertificatePassword), format: 'pem' }
      : { ...fromPkcs12(content, clientCertificatePassword), format: 'pfx' };
  }

  if (clientCertificateBase64) {
    return { ...fromPkcs12(decodeBase64(clientCertificateBase64), clientCertificatePassword), format: 'pfx' };
  }

  throw new Error('no certificate is set');
}

function readCertificateFile(path: string) {
  try {
    return readFileSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`the file ${path} doesn't exist`, { cause: err });
    }

    throw err;
  }
}

function decodeBase64(value: string) {
  const base64 = value.replace(/\s/g, '');
  if (!base64 || !BASE64.test(base64)) {
    throw new Error(`${CLIENT_CERTIFICATE_BASE64_SETTING} isn't valid base64`);
  }

  return Buffer.from(base64, 'base64');
}

function fromPem(pem: string, password: string | undefined) {
  const blocks = [...pem.matchAll(PEM_BLOCK)].map(([text, label]) => ({ text, label }));

  const keyBlock = blocks.find(({ label }) => PEM_PRIVATE_KEY_LABELS.includes(label));
  if (!keyBlock) {
    throw new Error(blocks.some(({ label }) => label === 'EC PRIVATE KEY') ? NOT_RSA : 'the file has no private key');
  }

  // PKCS#8 keys say so in the label, older RSA keys in a Proc-Type header.
  const encrypted = keyBlock.label === 'ENCRYPTED PRIVATE KEY' || keyBlock.text.includes('Proc-Type: 4,ENCRYPTED');
  if (encrypted && !password) {
    throw new Error(ENCRYPTED_KEY_WITHOUT_PASSWORD);
  }

  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey({ key: keyBlock.text, format: 'pem', passphrase: encrypted ? password : undefined });
  } catch (err) {
    throw encrypted ? new Error(WRONG_PASSWORD) : err;
  }

  const certificates = blocks
    .filter(({ label }) => label === 'CERTIFICATE')
    .map(({ text }) => new X509Certificate(text));

  return fromKeyAndCertificates(privateKey, certificates);
}

function fromPkcs12(der: Buffer, password: string | undefined) {
  const forge = loadNodeForge();
  const p12 = openPkcs12(forge, der, password);

  const keyBag = [forge.pki.oids.pkcs8ShroudedKeyBag, forge.pki.oids.keyBag]
    .flatMap((type) => p12.getBags({ bagType: type })[type] ?? [])[0];
  if (!keyBag) {
    throw new Error('the file has no private key');
  }

  const certificates = (p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] ?? [])
    .map((bag) => new X509Certificate(certificateDerOf(forge, bag)));

  return fromKeyAndCertificates(privateKeyOf(forge, keyBag), certificates);
}

function openPkcs12(forge: NodeForge, der: Buffer, password: string | undefined) {
  // Without a password, try an empty one both ways it's written: as an empty
  // string, and as no password at all. OpenSSL and Windows don't agree.
  const attempts = password ? [password] : ['', undefined];
  const errors: unknown[] = [];

  for (const attempt of attempts) {
    try {
      // Parsed again on each try, since forge changes the ASN.1 as it decrypts it.
      return forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(der.toString('binary'), false), false, attempt);
    } catch (err) {
      errors.push(err);
    }
  }

  if (errors.some((err) => err instanceof Error && PKCS12_PASSWORD_ERROR.test(err.message))) {
    throw new Error(password ? WRONG_PASSWORD : ENCRYPTED_KEY_WITHOUT_PASSWORD);
  }

  throw errors[0];
}

/**
 * forge turns RSA keys into its own type and keeps others, such as EC keys, as
 * ASN.1. Both go back to PKCS#8 DER for Node.
 */
function privateKeyOf(forge: NodeForge, bag: Forge.pkcs12.Bag) {
  const privateKeyInfo = bag.key
    ? forge.pki.wrapRsaPrivateKey(forge.pki.privateKeyToAsn1(bag.key))
    : bag.asn1;

  return createPrivateKey({ key: derOf(forge, privateKeyInfo), format: 'der', type: 'pkcs8' });
}

/**
 * The certificate's DER, as it was in the file. forge keeps the ASN.1 of
 * certificates it can't read, but for the others only the parts it read, so
 * those are put back together.
 */
function certificateDerOf(forge: NodeForge, bag: Forge.pkcs12.Bag) {
  if (!bag.cert) {
    return derOf(forge, bag.asn1);
  }

  const { asn1 } = forge;
  const tbsCertificate = bag.cert.tbsCertificate;
  const fields = tbsCertificate.value as Forge.asn1.Asn1[];
  // The signature algorithm comes after the serial number, and after the
  // version when there is one.
  const signatureAlgorithm = fields[fields[0].tagClass === asn1.Class.CONTEXT_SPECIFIC ? 2 : 1];

  return derOf(forge, asn1.create(asn1.Class.UNIVERSAL, asn1.Type.SEQUENCE, true, [
    tbsCertificate,
    signatureAlgorithm,
    asn1.create(asn1.Class.UNIVERSAL, asn1.Type.BITSTRING, false, '\0' + bag.cert.signature),
  ]));
}

function derOf(forge: NodeForge, value: Forge.asn1.Asn1) {
  return Buffer.from(forge.asn1.toDer(value).getBytes(), 'binary');
}

function fromKeyAndCertificates(privateKey: KeyObject, certificates: X509Certificate[]): Omit<LoadedClientCertificate, 'format'> {
  if (certificates.length === 0) {
    throw new Error('the file has no certificate');
  }

  if (privateKey.asymmetricKeyType !== 'rsa') {
    throw new Error(NOT_RSA);
  }

  const leaf = certificates.find((certificate) => certificate.checkPrivateKey(privateKey));
  if (!leaf) {
    throw new Error('none of the certificates in the file matches the private key');
  }

  // x5c must run from the leaf up through each issuer, whatever order the file lists them in. Certificates outside
  // that chain are left out.
  const chain = [leaf];
  for (;;) {
    const last = chain[chain.length - 1];
    const issuer = certificates.find((certificate) => !chain.includes(certificate) && last.checkIssued(certificate) && last.verify(certificate.publicKey));
    if (!issuer) {
      break;
    }
    chain.push(issuer);
  }

  return {
    thumbprint: leaf.fingerprint.replace(/:/g, ''),
    thumbprintSha256: leaf.fingerprint256.replace(/:/g, ''),
    // MSAL needs the key as unencrypted PKCS#8, so other formats such as PKCS#1 are converted.
    privateKey: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    x5c: chain.map((certificate) => certificate.toString()).join(''),
  };
}
