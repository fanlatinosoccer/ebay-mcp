import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { ReturnFilesResponse } from '@/api/order-management/postOrder.js';
import { isRecord } from '@/utils/typeGuards.js';

/** Decoded-byte ceiling for one return file included in the tool result. */
const MAX_RETURN_FILE_BYTES = 5 * 1024 * 1024;

/** Decoded-byte ceiling for every return file included in one tool result. */
const MAX_RETURN_FILES_TOTAL_BYTES = 15 * 1024 * 1024;

const HAS_WHITESPACE = /\s/;
const WHITESPACE = /\s/g;
const LEADING_DOT = /^\./;

const IMAGE_MIME: Readonly<Record<string, string>> = {
  JPEG: 'image/jpeg',
  JPG: 'image/jpeg',
  PNG: 'image/png',
  GIF: 'image/gif',
};

const RESOURCE_MIME: Readonly<Record<string, string>> = {
  PDF: 'application/pdf',
  BMP: 'image/bmp',
  TIF: 'image/tiff',
  TIFF: 'image/tiff',
};

/** Options that choose which bytes to embed. They are not eBay query parameters. */
interface ReturnFilesFormatOptions {
  readonly returnId: string;
  readonly preferResized: boolean;
}

interface ChosenPayload {
  readonly data?: string;
  readonly bytes: number;
  readonly resized: boolean;
  readonly skip?: string;
}

const textResult = (text: string): CallToolResult => ({
  content: [{ type: 'text', text }],
});

const metadataValue = (value: unknown): string => (typeof value === 'string' ? value : '');

const metadataText = (file: Record<string, unknown>): string =>
  (
    [
      ['fileId', file.fileId],
      ['fileName', file.fileName],
      ['filePurpose', file.filePurpose],
      ['submitter', file.submitter],
      ['fileStatus', file.fileStatus],
    ] as const
  )
    .map(([label, value]) => `${label}: ${metadataValue(value)}`)
    .join('\n');

const base64Field = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim().length > 0 ? value : undefined;

/**
 * Decoded size of a base64 string. Whitespace is ignored and the string is not copied.
 *
 * @param base64 - Base64 payload, possibly with whitespace.
 * @returns Decoded byte length, or 0 when the string is empty.
 */
const decodedByteLength = (base64: string): number => {
  let length = 0;
  let trailingPadding = 0;
  for (const char of base64) {
    const whitespace = char === ' ' || char === '\n' || char === '\r' || char === '\t';
    if (!whitespace) {
      trailingPadding = char === '=' ? trailingPadding + 1 : 0;
      length += 1;
    }
  }
  if (length === 0) {
    return 0;
  }
  return Math.max(0, Math.floor((length * 3) / 4) - trailingPadding);
};

const compactBase64 = (value: string): string =>
  HAS_WHITESPACE.test(value) ? value.replace(WHITESPACE, '') : value;

const normalizeFormat = (fileFormat: string | undefined): string =>
  (fileFormat ?? '').trim().replace(LEADING_DOT, '').toUpperCase();

const mimeFor = (
  fileFormat: string | undefined,
): { kind: 'image' | 'resource'; mimeType: string } => {
  const format = normalizeFormat(fileFormat);
  const imageMime = IMAGE_MIME[format];
  if (imageMime) {
    return { kind: 'image', mimeType: imageMime };
  }
  return {
    kind: 'resource',
    mimeType: RESOURCE_MIME[format] ?? 'application/octet-stream',
  };
};

const fileIdOf = (file: Record<string, unknown>, index: number): string => {
  const { fileId } = file;
  return typeof fileId === 'string' && fileId.trim().length > 0 ? fileId : `file-${index + 1}`;
};

const fileUri = (returnId: string, fileId: string): string =>
  `ebay-return://return/${encodeURIComponent(returnId)}/file/${encodeURIComponent(fileId)}`;

const choosePayload = (
  file: Record<string, unknown>,
  preferResized: boolean,
  usedBytes: number,
): ChosenPayload => {
  const resizedData = base64Field(file.resizedFileData);
  const originalData = base64Field(file.fileData);
  const resized = preferResized && resizedData !== undefined;
  const data = resized ? resizedData : originalData;
  if (!data) {
    return { bytes: 0, resized: false, skip: 'skipped: no file data' };
  }

  const bytes = decodedByteLength(data);
  const format = normalizeFormat(typeof file.fileFormat === 'string' ? file.fileFormat : undefined);
  if (bytes > MAX_RETURN_FILE_BYTES) {
    return {
      bytes,
      resized,
      skip: `skipped: ${format || 'file'} decoded size is ${bytes} bytes, over the ${MAX_RETURN_FILE_BYTES} byte limit`,
    };
  }
  if (usedBytes + bytes > MAX_RETURN_FILES_TOTAL_BYTES) {
    return {
      bytes,
      resized,
      skip: `skipped: including this file would exceed the ${MAX_RETURN_FILES_TOTAL_BYTES} byte total payload limit`,
    };
  }
  return { data, bytes, resized };
};

const binaryBlock = (
  file: Record<string, unknown>,
  index: number,
  returnId: string,
  data: string,
): CallToolResult['content'][number] => {
  const mime = mimeFor(typeof file.fileFormat === 'string' ? file.fileFormat : undefined);
  const payload = compactBase64(data);
  if (mime.kind === 'image') {
    return { type: 'image', data: payload, mimeType: mime.mimeType };
  }
  return {
    type: 'resource',
    resource: {
      uri: fileUri(returnId, fileIdOf(file, index)),
      mimeType: mime.mimeType,
      blob: payload,
    },
  };
};

const fileContent = (
  file: unknown,
  index: number,
  options: ReturnFilesFormatOptions,
  usedBytes: number,
): { content: CallToolResult['content']; usedBytes: number } => {
  if (!isRecord(file)) {
    return {
      content: [{ type: 'text', text: `file ${index + 1}\nskipped: file entry was not an object` }],
      usedBytes,
    };
  }

  const chosen = choosePayload(file, options.preferResized, usedBytes);
  const source = chosen.data ? `\npayload: ${chosen.resized ? 'resizedFileData' : 'fileData'}` : '';
  const skipped = chosen.skip ? `\n${chosen.skip}` : '';
  const text = `${metadataText(file)}${source}${skipped}`;
  if (!chosen.data) {
    return { content: [{ type: 'text', text }], usedBytes };
  }

  return {
    content: [{ type: 'text', text }, binaryBlock(file, index, options.returnId, chosen.data)],
    usedBytes: usedBytes + chosen.bytes,
  };
};

/**
 * Formats Get Return Files as MCP content. JPEG, PNG, and GIF are image blocks.
 * PDF and any other format are embedded resources. Oversized files are named in
 * text and their base64 is left out. This function does not log the payload.
 *
 * @param document - eBay GetFileResponse. Binary fields are read and not logged.
 * @param options - Return id for resource URIs, and whether to prefer resized bytes.
 * @returns One text block per file, plus an image or resource when the bytes fit.
 *
 * @example
 * ```ts
 * formatReturnFiles({ files: [] }, { returnId: 'R-1', preferResized: false });
 * ```
 */
const formatReturnFiles = (
  document: ReturnFilesResponse,
  options: ReturnFilesFormatOptions,
): CallToolResult => {
  if (!Array.isArray(document.files)) {
    return textResult(`Return ${options.returnId} did not include a files array.`);
  }
  if (document.files.length === 0) {
    return textResult(`Return ${options.returnId} has no attached files.`);
  }

  const content: CallToolResult['content'] = [];
  let usedBytes = 0;
  for (const [index, file] of document.files.entries()) {
    const block = fileContent(file, index, options, usedBytes);
    const { content: blocks, usedBytes: nextUsedBytes } = block;
    content.push(...blocks);
    usedBytes = nextUsedBytes;
  }
  return { content };
};

export {
  MAX_RETURN_FILE_BYTES,
  MAX_RETURN_FILES_TOTAL_BYTES,
  type ReturnFilesFormatOptions,
  formatReturnFiles,
};
