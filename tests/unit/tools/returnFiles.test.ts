import {
  formatReturnFiles,
  MAX_RETURN_FILE_BYTES,
  MAX_RETURN_FILES_TOTAL_BYTES,
} from '@/tools/returnFiles.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it } from 'vitest';

const MANY_AS = /A{40}/;

const JPEG = 'JPEG_PAYLOAD_abc';
const PNG = 'PNG_PAYLOAD_def';
const GIF = 'GIF_PAYLOAD_ghi';
const PDF = 'PDF_PAYLOAD_jkl';
const WEBP = 'WEBP_PAYLOAD_mno';
const RESIZED = 'RESIZED_PAYLOAD_xyz';
const ORIGINAL = 'ORIGINAL_PAYLOAD_uvw';

const textOf = (result: CallToolResult): string =>
  result.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n');

/**
 * Base64 whose decoded length is at most `decoded` bytes.
 * The length is aligned down so a request for the per-file cap stays inside it.
 */
const base64ForDecoded = (decoded: number): string => {
  const raw = Math.floor((decoded * 4) / 3);
  const length = raw - (raw % 4);
  return 'A'.repeat(length);
};

describe('formatReturnFiles', () => {
  const document = {
    files: [
      {
        fileId: 'F-jpeg',
        fileName: 'front.jpg',
        filePurpose: 'ITEM_RELATED',
        submitter: 'BUYER',
        fileStatus: 'PUBLISHED',
        fileFormat: 'JPEG',
        fileData: JPEG,
        resizedFileData: RESIZED,
        secureUrl: 'https://files.example.test/secret',
      },
      {
        fileId: 'F-png',
        fileName: 'side.png',
        filePurpose: 'ITEM_RELATED',
        submitter: 'SELLER',
        fileStatus: 'CREATED',
        fileFormat: '.PNG',
        fileData: PNG,
      },
      {
        fileId: 'F-gif',
        fileName: 'loop.gif',
        filePurpose: 'LABEL_RELATED',
        submitter: 'EBAY',
        fileStatus: 'PUBLISHED',
        fileFormat: 'gif',
        fileData: GIF,
      },
      {
        fileId: 'F pdf',
        fileName: 'label.pdf',
        filePurpose: 'REFUND_RELATED',
        submitter: 'SELLER',
        fileStatus: 'PUBLISHED',
        fileFormat: 'PDF',
        fileData: PDF,
      },
      {
        fileId: 'F-webp',
        fileName: 'other.webp',
        filePurpose: 'UNKNOWN',
        submitter: 'OTHER',
        fileStatus: 'UNKNOWN',
        fileFormat: 'WEBP',
        fileData: WEBP,
      },
    ],
  };

  it('returns image blocks for JPEG, PNG, and GIF and resources for PDF and unknown formats', () => {
    const result = formatReturnFiles(document, { returnId: 'R/1', preferResized: false });
    const text = textOf(result);

    expect(text).toContain('fileId: F-jpeg');
    expect(text).toContain('fileName: front.jpg');
    expect(text).toContain('filePurpose: ITEM_RELATED');
    expect(text).toContain('submitter: BUYER');
    expect(text).toContain('fileStatus: PUBLISHED');
    expect(text).toContain('payload: fileData');
    expect(text).not.toContain(JPEG);
    expect(text).not.toContain(RESIZED);
    expect(text).not.toContain('https://files.example.test/secret');

    expect(result.content).toEqual([
      { type: 'text', text: expect.stringContaining('fileId: F-jpeg') },
      { type: 'image', data: JPEG, mimeType: 'image/jpeg' },
      { type: 'text', text: expect.stringContaining('fileId: F-png') },
      { type: 'image', data: PNG, mimeType: 'image/png' },
      { type: 'text', text: expect.stringContaining('fileId: F-gif') },
      { type: 'image', data: GIF, mimeType: 'image/gif' },
      { type: 'text', text: expect.stringContaining('fileId: F pdf') },
      {
        type: 'resource',
        resource: {
          uri: 'ebay-return://return/R%2F1/file/F%20pdf',
          mimeType: 'application/pdf',
          blob: PDF,
        },
      },
      { type: 'text', text: expect.stringContaining('fileId: F-webp') },
      {
        type: 'resource',
        resource: {
          uri: 'ebay-return://return/R%2F1/file/F-webp',
          mimeType: 'application/octet-stream',
          blob: WEBP,
        },
      },
    ]);
  });

  it('uses resizedFileData when preferResized is true and that field is present', () => {
    const result = formatReturnFiles(
      {
        files: [
          {
            fileId: 'F-1',
            fileName: 'a.jpg',
            filePurpose: 'ITEM_RELATED',
            submitter: 'BUYER',
            fileStatus: 'PUBLISHED',
            fileFormat: 'JPG',
            fileData: ORIGINAL,
            resizedFileData: ` ${RESIZED} `,
          },
          {
            fileId: 'F-2',
            fileName: 'b.jpg',
            filePurpose: 'ITEM_RELATED',
            submitter: 'BUYER',
            fileStatus: 'PUBLISHED',
            fileFormat: 'JPEG',
            fileData: ORIGINAL,
          },
        ],
      },
      { returnId: 'R-1', preferResized: true },
    );

    const images = result.content.filter((block) => block.type === 'image');
    expect(images).toEqual([
      { type: 'image', data: RESIZED, mimeType: 'image/jpeg' },
      { type: 'image', data: ORIGINAL, mimeType: 'image/jpeg' },
    ]);
    expect(textOf(result)).toContain('payload: resizedFileData');
    expect(textOf(result)).toContain('payload: fileData');
    expect(textOf(result)).not.toContain(RESIZED);
  });

  it('maps BMP to an embedded image resource and strips whitespace from base64', () => {
    const result = formatReturnFiles(
      {
        files: [
          {
            fileId: 'F-bmp',
            fileName: 'scan.bmp',
            filePurpose: 'ITEM_RELATED',
            submitter: 'BUYER',
            fileStatus: 'PUBLISHED',
            fileFormat: 'BMP',
            fileData: 'QUJD RA==',
          },
        ],
      },
      { returnId: 'R-1', preferResized: false },
    );

    expect(result.content[1]).toEqual({
      type: 'resource',
      resource: {
        uri: 'ebay-return://return/R-1/file/F-bmp',
        mimeType: 'image/bmp',
        blob: 'QUJDRA==',
      },
    });
  });

  it('skips a file over 5 MB decoded and does not put the base64 in the text', () => {
    const huge = base64ForDecoded(MAX_RETURN_FILE_BYTES + 3);
    const result = formatReturnFiles(
      {
        files: [
          {
            fileId: 'F-big',
            fileName: 'huge.jpg',
            filePurpose: 'ITEM_RELATED',
            submitter: 'BUYER',
            fileStatus: 'PUBLISHED',
            fileFormat: 'JPEG',
            fileData: huge,
          },
        ],
      },
      { returnId: 'R-1', preferResized: false },
    );

    expect(result.content).toHaveLength(1);
    expect(result.content[0]).toMatchObject({ type: 'text' });
    const text = textOf(result);
    expect(text).toContain('fileId: F-big');
    expect(text).toContain(`over the ${MAX_RETURN_FILE_BYTES} byte limit`);
    expect(text).not.toMatch(MANY_AS);
    expect(text).not.toContain('payload:');
  });

  it('stops embedding files once the 15 MB total payload cap is reached', () => {
    const full = base64ForDecoded(MAX_RETURN_FILE_BYTES);
    const extra = base64ForDecoded(64);
    const result = formatReturnFiles(
      {
        files: [0, 1, 2, 3].map((index) => ({
          fileId: `F-${index}`,
          fileName: `${index}.jpg`,
          filePurpose: 'ITEM_RELATED',
          submitter: 'BUYER',
          fileStatus: 'PUBLISHED',
          fileFormat: 'JPEG',
          fileData: index < 3 ? full : extra,
        })),
      },
      { returnId: 'R-1', preferResized: false },
    );

    const images = result.content.filter((block) => block.type === 'image');
    expect(images).toHaveLength(3);
    expect(textOf(result)).toContain(
      `skipped: including this file would exceed the ${MAX_RETURN_FILES_TOTAL_BYTES} byte total payload limit`,
    );
    expect(textOf(result)).not.toMatch(MANY_AS);
  });

  it('flags a missing payload and a non-object entry without throwing', () => {
    const result = formatReturnFiles(
      { files: [{ fileId: 'F-empty', fileFormat: 'JPEG' }, 'not-a-file'] },
      { returnId: 'R-1', preferResized: false },
    );

    expect(textOf(result)).toContain('fileId: F-empty');
    expect(textOf(result)).toContain('skipped: no file data');
    expect(textOf(result)).toContain('skipped: file entry was not an object');
    expect(result.content.some((block) => block.type === 'image')).toBe(false);
  });

  it('reports an empty list and a missing files array', () => {
    expect(
      textOf(formatReturnFiles({ files: [] }, { returnId: 'R-9', preferResized: false })),
    ).toBe('Return R-9 has no attached files.');
    expect(textOf(formatReturnFiles({}, { returnId: 'R-9', preferResized: false }))).toBe(
      'Return R-9 did not include a files array.',
    );
  });
});
