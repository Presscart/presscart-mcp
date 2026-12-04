import test from 'node:test';
import assert from 'node:assert/strict';

import {
  assertGoogleDocUrl,
  assertQuestionnaireFile,
  buildUploadFormData,
} from './file-upload.js';

test('builds upload form data for supported files', () => {
  const formData = buildUploadFormData([
    {
      file_name: 'brief.pdf',
      mime_type: 'application/pdf',
      content_base64: Buffer.from('pdf').toString('base64'),
    },
  ]);

  assert.ok(formData instanceof FormData);
});

test('rejects plain text uploads', () => {
  assert.throws(
    () =>
      buildUploadFormData([
        {
          file_name: 'notes.txt',
          mime_type: 'text/plain' as never,
          content_base64: Buffer.from('notes').toString('base64'),
        },
      ]),
    /Unsupported file extension/
  );
});

test('accepts only document files for campaign questionnaires', () => {
  assert.doesNotThrow(() => assertQuestionnaireFile('questionnaire.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'));

  assert.throws(
    () => assertQuestionnaireFile('questionnaire.txt', 'text/plain'),
    /Questionnaire uploads only support PDF, DOC, and DOCX/
  );
});

test('accepts only HTTPS Google Docs URLs for article uploads', () => {
  assert.doesNotThrow(() => assertGoogleDocUrl('https://docs.google.com/document/d/example/edit'));

  assert.throws(
    () => assertGoogleDocUrl('https://example.com/document/d/example/edit'),
    /must be an HTTPS Google Docs URL/
  );
  assert.throws(
    () => assertGoogleDocUrl('https://user:pass@docs.google.com/document/d/example/edit'),
    /must be an HTTPS Google Docs URL/
  );
  assert.throws(
    () => assertGoogleDocUrl('https://docs.google.com:8443/document/d/example/edit'),
    /must be an HTTPS Google Docs URL/
  );
  assert.throws(
    () => assertGoogleDocUrl('https://docs.google.com/document/d/example/edit\r\n'),
    /must be a valid URL/
  );
});

test('validates strict base64, data URL prefixes, file names, extensions, and MIME pairing', () => {
  const validB64 = Buffer.from('hello pdf').toString('base64');

  assert.doesNotThrow(() =>
    buildUploadFormData([
      {
        file_name: 'brief.pdf',
        mime_type: 'application/pdf',
        content_base64: `data:application/pdf;base64,${validB64.slice(0, 4)}\n${validB64.slice(4)}`,
      },
    ])
  );

  // Valid RFC 2397 MIME parameters before ;base64,
  for (const dataUrl of [
    `data:application/pdf;name=brief.pdf;base64,${validB64}`,
    `data:application/pdf;charset=utf-8;name=brief.pdf;base64,${validB64}`,
  ]) {
    const formData = buildUploadFormData([
      {
        file_name: 'brief.pdf',
        mime_type: 'application/pdf',
        content_base64: dataUrl,
      },
    ]);
    const uploaded = formData.get('files');
    assert.ok(uploaded instanceof File);
    assert.equal(uploaded.size, Buffer.from('hello pdf').byteLength);
  }

  for (const badBase64 of [
    'data:text/plain,hello',
    `prefix,${validB64}`,
    'not!valid@base64',
    'abc',
    'data:application/pdf;base64,',
    'data:;base64,YWJj',
    `data:application/pdf;invalidparam;base64,${validB64}`,
    `data:application/pdf;name=;base64,${validB64}`,
  ]) {
    assert.throws(
      () =>
        buildUploadFormData([
          {
            file_name: 'brief.pdf',
            mime_type: 'application/pdf',
            content_base64: badBase64,
          },
        ]),
      /content_base64/,
      `should reject ${badBase64}`
    );
  }

  // Reject extension-less or dotfile names
  for (const noExt of ['pdf', '.pdf']) {
    assert.throws(
      () =>
        buildUploadFormData([
          { file_name: noExt, mime_type: 'application/pdf', content_base64: validB64 },
        ]),
      /Unsupported file extension/
    );
  }

  // Reject mismatched extension and MIME type
  assert.throws(
    () =>
      buildUploadFormData([
        { file_name: 'image.png', mime_type: 'application/pdf', content_base64: validB64 },
      ]),
    /does not match MIME type/
  );
  assert.throws(
    () => assertQuestionnaireFile('brief.pdf', 'application/msword'),
    /Questionnaire uploads only support PDF, DOC, and DOCX/
  );

  // Reject unsafe file names
  for (const badName of ['../brief.pdf', 'dir/brief.pdf', 'dir\\brief.pdf', 'a..b.pdf', 'a\0.pdf', 'a\n.pdf']) {
    assert.throws(
      () =>
        buildUploadFormData([
          { file_name: badName, mime_type: 'application/pdf', content_base64: validB64 },
        ]),
      /Invalid file_name/,
      `should reject ${JSON.stringify(badName)}`
    );
  }
});
