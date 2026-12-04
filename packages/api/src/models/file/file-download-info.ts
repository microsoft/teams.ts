/**
 *
 * An interface representing FileDownloadInfo.
 * The content of a `file.download.info` attachment, describing an uploaded file received in a personal (1:1) chat.
 * The file is fetched from the short-lived `downloadUrl`, used as is. The URL may require the bot's app-only SharePoint token, acquired in `tenantId`.
 *
 */
export type FileDownloadInfo = {
  /**
   * @member {string} [downloadUrl] Short-lived URL the file can be fetched from, used as is. It may require the bot's app-only SharePoint token for the URL's host, sent in the `Authorization` header.
   */
  downloadUrl?: string;

  /**
   * @member {string} [tenantId] The tenant to acquire the bot's SharePoint token in when fetching `downloadUrl`. When absent, the SDK uses the conversation's tenant.
   */
  tenantId?: string;

  /**
   * @member {string} [uniqueId] The ODSP/OneDrive identifier for the file. Useful for correlation, dedup and logging, but not for retrieval: a Graph fetch resolves bytes from the attachment's `contentUrl` through `/shares`, and this value arrives as a GUID, which is a SharePoint `listItemUniqueId` shape rather than a Graph `driveItem.id`.
   */
  uniqueId?: string;

  /**
   * @member {string} [fileType] Type of file (extension, e.g. `pdf`, `docx`).
   */
  fileType?: string;

  /**
   * @member {string} [etag] A server-assigned version tag identifying this version of the file's contents, for detecting whether the file changed between reads.
   * Read-only; populated when Teams provides it with the file.
   */
  etag?: string;
};
