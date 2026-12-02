import {
  FileAccessError,
  FileDownloadError,
  FileError,
  FileDownloadReason,
  FileSharePointTokenError,
  FileSharePointTokenReason,
  FileUrlExpiredError,
} from './errors';

describe('FileDownloadError guidance', () => {
  it.each<[FileDownloadReason, number, string | undefined, string]>([
    ['notFound', 404, undefined, 'cannot download file: the file wasn\'t found (status 404). It may have been deleted or moved.'],
    ['throttled', 429, undefined, 'cannot download file: the request was throttled (status 429). Retry later.'],
    ['throttled', 503, '120', 'cannot download file: the request was throttled (status 503). Retry after 120 seconds.'],
    [
      'throttled',
      429,
      'Wed, 21 Oct 2026 07:28:00 GMT',
      'cannot download file: the request was throttled (status 429). Retry after Wed, 21 Oct 2026 07:28:00 GMT.',
    ],
    ['failed', 500, undefined, 'cannot download file: the request failed (status 500).'],
  ])('says what a %s %i means', (reason, status, retryAfter, message) => {
    expect(new FileDownloadError(reason, status, { retryAfter }).message).toBe(message);
  });

  it('needs no options', () => {
    const error = new FileDownloadError('failed', 500);

    expect(error).toMatchObject({
      name: 'FileDownloadError',
      message: 'cannot download file: the request failed (status 500).',
      reason: 'failed',
      status: 500,
    });
    expect(error.errorCode).toBeUndefined();
    expect(error.retryAfter).toBeUndefined();
  });

  it('is an Error but not a FileError', () => {
    const error = new FileDownloadError('failed', 500);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(FileError);
  });
});

describe('FileAccessError guidance', () => {
  it('keeps the Graph wording by default', () => {
    expect(new FileAccessError(403, 'agenticUser').message).toBe(
      'cannot fetch file bytes through Graph: access was denied for the agentic user. The required scope may not be consented, the file may never have been shared with that identity, or the drive item may not exist'
    );
  });

  it('says a download URL that hasn\'t expired was refused for the app, and that sending the file again likely won\'t help', () => {
    const error = new FileAccessError(403, 'app', undefined, { errorCode: 'accessDenied', route: 'downloadUrl' });

    expect(error).toBeInstanceOf(FileError);
    expect(error).toMatchObject({ status: 403, actor: 'app', errorCode: 'accessDenied', details: undefined });
    expect(error.message).toBe(
      'cannot download file: SharePoint refused the request for the app (status 403, code accessDenied). The download URL hasn\'t expired, so sending the file again likely won\'t help.'
    );
  });
});

describe('FileSharePointTokenError guidance', () => {
  it.each<FileSharePointTokenReason>(['noCredential', 'agenticIdentity', 'credentialFailed', 'noTenant', 'clientSecretToken'])(
    'says no request was sent for %s',
    (reason) => {
      expect(new FileSharePointTokenError(reason).message).toMatch(/no request was sent/i);
    }
  );

  it('points a failed token request at its cause and common credential problems', () => {
    const message = new FileSharePointTokenError('credentialFailed').message;

    expect(message).toContain('The error\'s `cause` has the reason.');
    expect(message).toContain(
      'has no service principal in the file\'s tenant, or its certificate, federated identity credential or managed identity is missing, expired or doesn\'t match.'
    );
  });

  it('points a client secret\'s token at a credential for file downloads', () => {
    const message = new FileSharePointTokenError('clientSecretToken').message;

    expect(message).toContain('issued for a client secret');
    expect(message).toContain('Configure a certificate, a federated identity credential or a managed identity');
  });

  it('lists every credential for file downloads when the bot has none', () => {
    expect(new FileSharePointTokenError('noCredential').message).toContain(
      'Configure a certificate, a federated identity credential or a managed identity for the bot.'
    );
  });

  it('doesn\'t ask an agentic identity\'s turn to add a credential', () => {
    const message = new FileSharePointTokenError('agenticIdentity').message;

    expect(message).toContain('this turn is from an agentic identity');
    expect(message).not.toMatch(/configure|certificate|add a/i);
  });
});

describe('FileUrlExpiredError guidance', () => {
  it('states the URL cannot be renewed, and offers no permission remedy', () => {
    const message = new FileUrlExpiredError('firstFetch').message;

    expect(message).not.toContain('not available via the SDK');
    expect(message).not.toContain('Files.Read.All');
    expect(message).not.toContain('Graph');
    expect(message).toContain('sent again');
  });

  it('still points a repeat read at reusing the downloaded file', () => {
    const message = new FileUrlExpiredError('reread').message;

    expect(message).toContain('DownloadedFile');
    expect(message).not.toContain('Files.Read.All');
  });
});
