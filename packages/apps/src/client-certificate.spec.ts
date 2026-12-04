import { createHash, createPrivateKey, generateKeyPairSync, type KeyObject, randomBytes, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';

import forge from 'node-forge';

import { loadClientCertificate, LoadedClientCertificate } from './client-certificate';
import * as nodeForge from './node-forge';

const PASSWORD = 'pfx-password';
const ENCRYPTED_WITHOUT_PASSWORD = 'the private key is encrypted. Set clientCertificatePassword (CLIENT_CERTIFICATE_PASSWORD)';
const WRONG_PASSWORD = 'the password is wrong or the file is damaged';
const NOT_RSA = 'the certificate must use an RSA key; Microsoft Entra ID supports only RSA';
const INVALID_BASE64 = 'clientCertificateBase64 (CLIENT_CERTIFICATE_BASE64) isn\'t valid base64';

const OID = {
  data: '1.2.840.113549.1.7.1',
  encryptedData: '1.2.840.113549.1.7.6',
  keyBag: '1.2.840.113549.1.12.10.1.1',
  pkcs8ShroudedKeyBag: '1.2.840.113549.1.12.10.1.2',
  certBag: '1.2.840.113549.1.12.10.1.3',
  x509Certificate: '1.2.840.113549.1.9.22.1',
  rc2With40BitKey: '1.2.840.113549.1.12.1.6',
  sha1: '1.3.14.3.2.26',
  sha256: '2.16.840.1.101.3.4.2.1',
  sha256WithRsa: '1.2.840.113549.1.1.11',
  ecdsaWithSha256: '1.2.840.10045.4.3.2',
  commonName: '2.5.4.3',
};

type Identity = { name: string; publicKey: KeyObject; privateKey: KeyObject };
type Encryption = 'none' | 'aes256' | '3des' | 'rc2-40';
type Pkcs12Options = {
  /** `null` is no password at all, which a PFX writes differently from an empty one. */
  password: string | null;
  keys?: KeyObject[];
  certificates?: Buffer[];
  keyEncryption?: Encryption;
  certificateEncryption?: Encryption;
  mac?: 'sha256' | 'sha1' | 'none';
};

function derElement(tag: number, ...contents: Buffer[]) {
  const body = Buffer.concat(contents);
  const lengthBytes: number[] = [];
  for (let n = body.length; n > 0; n >>= 8) {
    lengthBytes.unshift(n & 0xff);
  }
  const length = body.length < 0x80 ? [body.length] : [0x80 | lengthBytes.length, ...lengthBytes];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}

const sequence = (...contents: Buffer[]) => derElement(0x30, ...contents);
const tagged = (...contents: Buffer[]) => derElement(0xa0, ...contents);
const octetString = (value: Buffer) => derElement(0x04, value);
const nullValue = () => derElement(0x05);
const oid = (value: string) => derElement(0x06, Buffer.from(forge.asn1.oidToDer(value).getBytes(), 'binary'));

function integer(value: number) {
  const bytes: number[] = [];
  for (let n = value; bytes.length === 0 || n > 0; n >>= 8) {
    bytes.unshift(n & 0xff);
  }
  return derElement(0x02, Buffer.from(bytes[0] & 0x80 ? [0, ...bytes] : bytes));
}

const toBinary = (value: Buffer) => value.toString('binary');
const fromBinary = (value: string) => Buffer.from(value, 'binary');
const forgeBuffer = (value: Buffer) => forge.util.createBuffer(toBinary(value));

let serialNumber = 0;

/**
 * A certificate for the subject's key, signed with the issuer's key. Self-signed by default. Version 3 unless
 * `version` is 1, which has no version field.
 */
function certificate(subject: Identity, issuer: Identity = subject, version: 1 | 3 = 3) {
  const algorithm = issuer.privateKey.asymmetricKeyType === 'ec'
    ? sequence(oid(OID.ecdsaWithSha256))
    : sequence(oid(OID.sha256WithRsa), nullValue());
  const name = (commonName: string) =>
    sequence(derElement(0x31, sequence(oid(OID.commonName), derElement(0x0c, Buffer.from(commonName)))));
  const tbs = sequence(
    ...(version === 3 ? [tagged(integer(2))] : []),
    integer(++serialNumber),
    algorithm,
    name(issuer.name),
    sequence(derElement(0x17, Buffer.from('250101000000Z')), derElement(0x17, Buffer.from('350101000000Z'))),
    name(subject.name),
    subject.publicKey.export({ type: 'spki', format: 'der' })
  );
  return sequence(tbs, algorithm, derElement(0x03, Buffer.from([0]), sign('sha256', tbs, issuer.privateKey)));
}

function toPem(label: string, der: Buffer) {
  return `-----BEGIN ${label}-----\n${(der.toString('base64').match(/.{1,64}/g) ?? []).join('\n')}\n-----END ${label}-----\n`;
}

function keyPem(key: KeyObject, type: 'pkcs8' | 'pkcs1' | 'sec1' = 'pkcs8', passphrase?: string) {
  return key.export({ type, format: 'pem', ...(passphrase ? { cipher: 'aes-256-cbc', passphrase } : {}) }).toString();
}

/**
 * Encrypts DER the way a PFX does. forge's encryptPrivateKeyInfo encrypts any
 * ASN.1, not just keys, but has no RC2, which older PFX files use for the
 * certificates, so that one is done here.
 */
function encrypt(der: Buffer, password: string | null, encryption: Exclude<Encryption, 'none'>) {
  if (encryption === 'rc2-40') {
    const salt = randomBytes(8);
    const iterations = 2048;
    const key = forge.pkcs12.generateKey(password, forgeBuffer(salt), 1, iterations, 5);
    const iv = forge.pkcs12.generateKey(password, forgeBuffer(salt), 2, iterations, 8);
    const cipher = forge.rc2.createEncryptionCipher(key, 40);
    cipher.start(iv);
    cipher.update(forgeBuffer(der));
    cipher.finish();
    return {
      algorithm: sequence(oid(OID.rc2With40BitKey), sequence(octetString(salt), integer(iterations))),
      encrypted: fromBinary(cipher.output.getBytes()),
    };
  }

  const encryptedInfo = forge.pki.encryptPrivateKeyInfo(
    forge.asn1.fromDer(toBinary(der)),
    password as string,
    { algorithm: encryption, prfAlgorithm: 'sha256', count: 2048 }
  );
  const [algorithm, encrypted] = encryptedInfo.value as forge.asn1.Asn1[];
  return { algorithm: fromBinary(forge.asn1.toDer(algorithm).getBytes()), encrypted: fromBinary(encrypted.value as string) };
}

function keyBag(key: KeyObject, password: string | null, encryption: Encryption) {
  const privateKeyInfo = key.export({ type: 'pkcs8', format: 'der' });
  if (encryption === 'none') {
    return sequence(oid(OID.keyBag), tagged(privateKeyInfo));
  }

  const { algorithm, encrypted } = encrypt(privateKeyInfo, password, encryption);
  return sequence(oid(OID.pkcs8ShroudedKeyBag), tagged(sequence(algorithm, octetString(encrypted))));
}

function certificateBag(der: Buffer) {
  return sequence(oid(OID.certBag), tagged(sequence(oid(OID.x509Certificate), tagged(octetString(der)))));
}

function contentInfo(bags: Buffer[], password: string | null, encryption: Encryption) {
  const safeContents = sequence(...bags);
  if (encryption === 'none') {
    return sequence(oid(OID.data), tagged(octetString(safeContents)));
  }

  const { algorithm, encrypted } = encrypt(safeContents, password, encryption);
  return sequence(
    oid(OID.encryptedData),
    tagged(sequence(integer(0), sequence(oid(OID.data), algorithm, derElement(0x80, encrypted))))
  );
}

function macData(authenticatedSafe: Buffer, password: string | null, algorithm: 'sha256' | 'sha1') {
  const md = algorithm === 'sha256' ? forge.md.sha256.create() : forge.md.sha1.create();
  const salt = randomBytes(8);
  const iterations = 2048;
  const hmac = forge.hmac.create();
  hmac.start(md, forge.pkcs12.generateKey(password, forgeBuffer(salt), 3, iterations, md.digestLength, md));
  hmac.update(toBinary(authenticatedSafe));
  const digest = fromBinary(hmac.getMac().getBytes());
  return sequence(sequence(sequence(oid(OID[algorithm]), nullValue()), octetString(digest)), octetString(salt), integer(iterations));
}

/** A PFX with the certificates in one safe and the keys in another, as OpenSSL and Windows write them. */
function pkcs12(options: Pkcs12Options) {
  const { password, keys = [], certificates = [], keyEncryption = 'aes256', certificateEncryption = 'aes256', mac = 'sha256' } = options;
  const authenticatedSafe = sequence(
    ...(certificates.length > 0 ? [contentInfo(certificates.map(certificateBag), password, certificateEncryption)] : []),
    ...(keys.length > 0 ? [contentInfo(keys.map((key) => keyBag(key, password, keyEncryption)), password, 'none')] : [])
  );
  return sequence(
    integer(3),
    sequence(oid(OID.data), tagged(octetString(authenticatedSafe))),
    ...(mac === 'none' ? [] : [macData(authenticatedSafe, password, mac)])
  );
}

function expectLoaded(
  format: LoadedClientCertificate['format'],
  loaded: LoadedClientCertificate,
  privateKey: KeyObject,
  leaf: Buffer,
  ...chain: Buffer[]
) {
  expect(loaded).toEqual({
    format,
    thumbprint: createHash('sha1').update(leaf).digest('hex').toUpperCase(),
    thumbprintSha256: createHash('sha256').update(leaf).digest('hex').toUpperCase(),
    x5c: [leaf, ...chain].map((der) => toPem('CERTIFICATE', der)).join(''),
  });
  expect(loaded.privateKey).toBe(keyPem(privateKey));
}

function errorOf(load: () => unknown) {
  try {
    load();
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected an error');
}

describe('loadClientCertificate', () => {
  let dir: string;
  let fileCount = 0;
  let rsa: Identity;
  let other: Identity;
  let ec: Identity;
  let ca: Identity;
  let ecCa: Identity;
  let intermediate: Identity;
  let rsaCertificate: Buffer;
  let ecCertificate: Buffer;
  let caCertificate: Buffer;
  let ecCaCertificate: Buffer;
  let leafFromCa: Buffer;
  let leafFromEcCa: Buffer;
  let intermediateCertificate: Buffer;
  let leafFromIntermediate: Buffer;

  const identity = (name: string, type: 'rsa' | 'ec'): Identity => ({
    name,
    ...(type === 'rsa' ? generateKeyPairSync('rsa', { modulusLength: 2048 }) : generateKeyPairSync('ec', { namedCurve: 'P-256' })),
  });

  const write = (content: string | Buffer, extension: string) => {
    const path = join(dir, `${++fileCount}.${extension}`);
    writeFileSync(path, content, 'utf8');
    return path;
  };
  const fromPemFile = (content: string, password?: string) =>
    loadClientCertificate({ clientCertificatePath: write(content, 'pem'), clientCertificatePassword: password });
  const fromPfxFile = (content: Buffer, password?: string) =>
    loadClientCertificate({ clientCertificatePath: write(content, 'pfx'), clientCertificatePassword: password });
  const rsaPfx = (options: Omit<Pkcs12Options, 'keys' | 'certificates'>) =>
    pkcs12({ keys: [rsa.privateKey], certificates: [rsaCertificate], ...options });

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'teams-client-certificate-'));
    rsa = identity('teams-sdk-test', 'rsa');
    other = identity('teams-sdk-other', 'rsa');
    ec = identity('teams-sdk-ec', 'ec');
    ca = identity('teams-sdk-ca', 'rsa');
    ecCa = identity('teams-sdk-ec-ca', 'ec');
    intermediate = identity('teams-sdk-intermediate', 'rsa');
    rsaCertificate = certificate(rsa);
    ecCertificate = certificate(ec);
    caCertificate = certificate(ca);
    ecCaCertificate = certificate(ecCa);
    leafFromCa = certificate(rsa, ca);
    leafFromEcCa = certificate(rsa, ecCa);
    intermediateCertificate = certificate(intermediate, ca);
    leafFromIntermediate = certificate(rsa, intermediate);
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  describe('from a PEM file', () => {
    const certificatePem = () => toPem('CERTIFICATE', rsaCertificate);

    it.each([
      ['a PKCS#8 key, then the certificate', () => keyPem(rsa.privateKey) + certificatePem()],
      ['the certificate, then the key', () => certificatePem() + keyPem(rsa.privateKey)],
      ['a PKCS#1 key', () => keyPem(rsa.privateKey, 'pkcs1') + certificatePem()],
      ['Windows line endings', () => (keyPem(rsa.privateKey) + certificatePem()).replace(/\n/g, '\r\n')],
      ['text around the blocks', () => `Bag Attributes\n    localKeyID: 01\n${keyPem(rsa.privateKey)}subject=CN=teams-sdk-test\n${certificatePem()}`],
    ])('reads %s', (_, content) => {
      expectLoaded('pem', fromPemFile(content()), rsa.privateKey, rsaCertificate);
    });

    it('keeps the private key out of logs, inspection and JSON', () => {
      const loaded = fromPemFile(keyPem(rsa.privateKey) + certificatePem());

      expect(Object.keys(loaded)).not.toContain('privateKey');
      expect(JSON.stringify(loaded)).not.toContain('PRIVATE KEY');
      expect(inspect(loaded)).not.toContain('PRIVATE KEY');
      expect({ ...loaded }).not.toHaveProperty('privateKey');
    });

    it.each([
      ['an EC PRIVATE KEY', () => keyPem(ec.privateKey, 'sec1')],
      ['an encrypted EC PRIVATE KEY', () => keyPem(ec.privateKey, 'sec1', PASSWORD)],
      ['an EC key in a PKCS#8 PRIVATE KEY', () => keyPem(ec.privateKey)],
      ['an EC key in an ENCRYPTED PRIVATE KEY', () => keyPem(ec.privateKey, 'pkcs8', PASSWORD)],
    ])('rejects %s, since Entra ID takes only RSA', (_, key) => {
      expect(() => fromPemFile(key() + toPem('CERTIFICATE', ecCertificate), PASSWORD)).toThrow(new Error(NOT_RSA));
    });

    it('puts the certificate that matches the key first in x5c, then the rest of the chain', () => {
      const content = toPem('CERTIFICATE', caCertificate) + keyPem(rsa.privateKey) + toPem('CERTIFICATE', leafFromCa);

      expectLoaded('pem', fromPemFile(content), rsa.privateKey, leafFromCa, caCertificate);
    });

    it('orders x5c by issuer when the file lists the root first, and leaves out a certificate outside the chain', () => {
      const content = toPem('CERTIFICATE', caCertificate) + keyPem(rsa.privateKey) + toPem('CERTIFICATE', leafFromIntermediate)
        + toPem('CERTIFICATE', ecCaCertificate) + toPem('CERTIFICATE', intermediateCertificate);

      expectLoaded('pem', fromPemFile(content), rsa.privateKey, leafFromIntermediate, intermediateCertificate, caCertificate);
    });

    describe.each([
      ['PKCS#8', 'pkcs8', 'ENCRYPTED PRIVATE KEY'],
      ['PKCS#1', 'pkcs1', 'Proc-Type: 4,ENCRYPTED'],
    ] as const)('with an encrypted %s key', (_, type, marker) => {
      const pair = () => ({ identity: rsa, certificate: rsaCertificate });
      const content = () => keyPem(pair().identity.privateKey, type, PASSWORD) + toPem('CERTIFICATE', pair().certificate);

      it('reads it with the password', () => {
        const pem = content();

        expect(pem).toContain(marker);
        expectLoaded('pem', fromPemFile(pem, PASSWORD), pair().identity.privateKey, pair().certificate);
      });

      it('asks for the password when none is set', () => {
        expect(() => fromPemFile(content())).toThrow(new Error(ENCRYPTED_WITHOUT_PASSWORD));
      });

      it('says the password is wrong', () => {
        expect(() => fromPemFile(content(), 'wrong-password')).toThrow(new Error(WRONG_PASSWORD));
      });
    });

    it('ignores the password when the key isn\'t encrypted', () => {
      expectLoaded('pem', fromPemFile(keyPem(rsa.privateKey) + certificatePem(), PASSWORD), rsa.privateKey, rsaCertificate);
    });

    it.each([
      ['has no private key', () => certificatePem(), 'the file has no private key'],
      ['has no certificate', () => keyPem(rsa.privateKey), 'the file has no certificate'],
      [
        'has a key that matches none of its certificates',
        () => keyPem(other.privateKey) + certificatePem(),
        'none of the certificates in the file matches the private key',
      ],
    ])('fails when the file %s', (_, content, reason) => {
      expect(() => fromPemFile(content())).toThrow(new Error(reason));
    });

    it('fails with the parser\'s error, not a password error, when a key that isn\'t encrypted can\'t be read', () => {
      const key = '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n';
      const parserError = errorOf(() => createPrivateKey({ key, format: 'pem' }));

      expect(errorOf(() => fromPemFile(key + certificatePem())).message).toBe(parserError.message);
    });
  });

  describe('from a PFX file', () => {
    describe.each([
      ['a modern PFX (AES-256, SHA-256 MAC)', { keyEncryption: 'aes256', certificateEncryption: 'aes256', mac: 'sha256' }],
      ['a legacy PFX (3DES, SHA-1 MAC)', { keyEncryption: '3des', certificateEncryption: '3des', mac: 'sha1' }],
      ['a legacy PFX with RC2-40 certificates', { keyEncryption: '3des', certificateEncryption: 'rc2-40', mac: 'sha1' }],
    ] as const)('%s with a password', (_, format) => {
      let file: Buffer;

      beforeAll(() => {
        file = rsaPfx({ ...format, password: PASSWORD });
      });

      it('is read with the password', () => {
        expectLoaded('pfx', fromPfxFile(file, PASSWORD), rsa.privateKey, rsaCertificate);
      });

      it('says the password is wrong', () => {
        expect(() => fromPfxFile(file, 'wrong-password')).toThrow(new Error(WRONG_PASSWORD));
      });

      it('asks for the password when none is set', () => {
        expect(() => fromPfxFile(file)).toThrow(new Error(ENCRYPTED_WITHOUT_PASSWORD));
      });
    });

    // A PFX without a password has either an empty password or none at all.
    describe.each([
      ['an empty password and nothing encrypted', { password: '', keyEncryption: 'none', certificateEncryption: 'none', mac: 'sha256' }],
      ['an empty password and AES-256', { password: '', keyEncryption: 'aes256', certificateEncryption: 'aes256', mac: 'sha256' }],
      ['no password and nothing encrypted', { password: null, keyEncryption: 'none', certificateEncryption: 'none', mac: 'sha1' }],
      ['no password, 3DES and RC2-40', { password: null, keyEncryption: '3des', certificateEncryption: 'rc2-40', mac: 'sha1' }],
      ['no MAC and nothing encrypted', { password: null, keyEncryption: 'none', certificateEncryption: 'none', mac: 'none' }],
    ] as const)('a PFX with %s', (_, format) => {
      it.each([
        ['isn\'t set', undefined],
        ['is empty', ''],
      ])('is read when the password %s', (_label, password) => {
        expectLoaded('pfx', fromPfxFile(rsaPfx(format), password), rsa.privateKey, rsaCertificate);
      });
    });

    it('rejects an EC key, since Entra ID takes only RSA', () => {
      const file = pkcs12({ password: PASSWORD, keys: [ec.privateKey], certificates: [ecCertificate] });

      expect(() => fromPfxFile(file, PASSWORD)).toThrow(new Error(NOT_RSA));
      expect(() => loadClientCertificate({ clientCertificateBase64: file.toString('base64'), clientCertificatePassword: PASSWORD })).toThrow(new Error(NOT_RSA));
    });

    it.each([
      ['an RSA', () => caCertificate, () => leafFromCa],
      ['an EC', () => ecCaCertificate, () => leafFromEcCa],
    ])('puts the certificate that matches the key first in x5c, then the rest of the chain, with %s issuer', (_, issuer, leaf) => {
      const file = pkcs12({ password: PASSWORD, keys: [rsa.privateKey], certificates: [issuer(), leaf()] });

      expectLoaded('pfx', fromPfxFile(file, PASSWORD), rsa.privateKey, leaf(), issuer());
    });

    it('orders x5c by issuer when the file lists the root first', () => {
      const file = pkcs12({ password: PASSWORD, keys: [rsa.privateKey], certificates: [caCertificate, leafFromIntermediate, intermediateCertificate] });

      expectLoaded('pfx', fromPfxFile(file, PASSWORD), rsa.privateKey, leafFromIntermediate, intermediateCertificate, caCertificate);
    });

    it.each([
      ['has no private key', () => ({ certificates: [rsaCertificate] }), 'the file has no private key'],
      ['has no certificate', () => ({ keys: [rsa.privateKey] }), 'the file has no certificate'],
      [
        'has a key that matches none of its certificates',
        () => ({ keys: [other.privateKey], certificates: [rsaCertificate] }),
        'none of the certificates in the file matches the private key',
      ],
    ])('fails when the file %s', (_, contents, reason) => {
      expect(() => fromPfxFile(pkcs12({ password: PASSWORD, ...contents() }), PASSWORD)).toThrow(new Error(reason));
    });

    it('reads a version 1 certificate, which has no version field', () => {
      const v1Certificate = certificate(rsa, rsa, 1);
      const file = pkcs12({ password: PASSWORD, keys: [rsa.privateKey], certificates: [v1Certificate] });

      expectLoaded('pfx', fromPfxFile(file, PASSWORD), rsa.privateKey, v1Certificate);
    });

    it('fails with the parser\'s error when the file isn\'t a PFX', () => {
      expect(errorOf(() => fromPfxFile(Buffer.from([0x30, 0x03, 0x02, 0x01, 0x03]))).message).toMatch(/PKCS#12/);
    });

    it('reads the format from the content, not the file name', () => {
      const pfxPath = write(rsaPfx({ password: PASSWORD }), 'pem');
      const pemPath = write(keyPem(rsa.privateKey) + toPem('CERTIFICATE', rsaCertificate), 'pfx');

      expectLoaded('pfx', loadClientCertificate({ clientCertificatePath: pfxPath, clientCertificatePassword: PASSWORD }), rsa.privateKey, rsaCertificate);
      expectLoaded('pem', loadClientCertificate({ clientCertificatePath: pemPath }), rsa.privateKey, rsaCertificate);
    });
  });

  describe('from base64', () => {
    const fromBase64 = (value: string, password?: string) =>
      loadClientCertificate({ clientCertificateBase64: value, clientCertificatePassword: password });

    it.each([
      ['as is', (base64: string) => base64],
      ['with line breaks and spaces', (base64: string) => ` ${(base64.match(/.{1,76}/g) ?? []).join('\r\n')}\n`],
    ])('reads a PFX %s', (_, format) => {
      const base64 = rsaPfx({ password: PASSWORD }).toString('base64');

      expectLoaded('pfx', fromBase64(format(base64), PASSWORD), rsa.privateKey, rsaCertificate);
    });

    it.each(['not base64!', 'abc', ' \n '])('fails when the value is %p', (value) => {
      expect(() => fromBase64(value, PASSWORD)).toThrow(new Error(INVALID_BASE64));
    });

    it('fails with the parser\'s error when the value isn\'t a PFX', () => {
      expect(errorOf(() => fromBase64(Buffer.from([0x30, 0x03, 0x02, 0x01, 0x03]).toString('base64'))).message).toMatch(/PKCS#12/);
    });
  });

  describe('from a path', () => {
    it('fails when the file doesn\'t exist', () => {
      const path = join(dir, 'missing.pfx');
      const error = errorOf(() => loadClientCertificate({ clientCertificatePath: path }));

      expect(error.message).toBe(`the file ${path} doesn't exist`);
      expect(error.cause).toMatchObject({ name: 'Error', code: 'ENOENT', path });
    });

    it('lets any other read error through', () => {
      expect(errorOf(() => loadClientCertificate({ clientCertificatePath: dir }))).toMatchObject({ code: 'EISDIR' });
    });

    it('fails when neither setting is set', () => {
      expect(() => loadClientCertificate({})).toThrow(new Error('no certificate is set'));
    });

    it('is used over base64', () => {
      const path = write(keyPem(rsa.privateKey) + toPem('CERTIFICATE', rsaCertificate), 'pem');

      expectLoaded('pem', loadClientCertificate({ clientCertificatePath: path, clientCertificateBase64: 'not base64!' }), rsa.privateKey, rsaCertificate);
    });
  });

  describe('node-forge, an optional peer dependency', () => {
    const NODE_FORGE_MISSING =
      'reading a .pfx or .p12 certificate needs the node-forge package. Install it with `npm install node-forge`, or use a PEM certificate.';

    let spies: jest.SpyInstance[] = [];

    afterEach(() => {
      spies.forEach((s) => s.mockRestore());
      spies = [];
    });

    const spyOnLoader = () => {
      const loader = jest.spyOn(nodeForge, 'loadNodeForge');
      spies.push(loader);
      return loader;
    };

    /** Makes `require('node-forge')` fail the way it does when the package isn't installed. */
    const withoutNodeForge = () => {
      const notFound = Object.assign(new Error('Cannot find module \'node-forge\''), { code: 'MODULE_NOT_FOUND' });
      const fakeRequire = (id: string) => {
        if (id === 'node-forge') {
          throw notFound;
        }
        throw new Error(`unexpected require of ${id}`);
      };
      spies.push(jest.spyOn(Module, 'createRequire').mockReturnValue(fakeRequire as unknown as NodeJS.Require));
      return notFound;
    };

    it('isn\'t loaded for a PEM certificate', () => {
      const loader = spyOnLoader();
      const pem = keyPem(rsa.privateKey) + toPem('CERTIFICATE', rsaCertificate);

      expectLoaded('pem', fromPemFile(pem), rsa.privateKey, rsaCertificate);
      expect(loader).not.toHaveBeenCalled();
    });

    it('reads a PEM certificate when node-forge isn\'t installed', () => {
      withoutNodeForge();

      expectLoaded('pem', fromPemFile(keyPem(rsa.privateKey) + toPem('CERTIFICATE', rsaCertificate)), rsa.privateKey, rsaCertificate);
    });

    it('is loaded for a PFX', () => {
      const loader = spyOnLoader();

      expectLoaded('pfx', fromPfxFile(rsaPfx({ password: PASSWORD }), PASSWORD), rsa.privateKey, rsaCertificate);
      expect(loader).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['a PFX file', () => fromPfxFile(rsaPfx({ password: PASSWORD }), PASSWORD)],
      ['a base64 PFX', () => loadClientCertificate({ clientCertificateBase64: rsaPfx({ password: PASSWORD }).toString('base64'), clientCertificatePassword: PASSWORD })],
    ])('says to install it, with the load error as the cause, when it isn\'t installed and %s is read', (_, load) => {
      const notFound = withoutNodeForge();

      const err = errorOf(load);

      expect(err.message).toBe(NODE_FORGE_MISSING);
      expect(err.cause).toBe(notFound);
    });
  });
});
