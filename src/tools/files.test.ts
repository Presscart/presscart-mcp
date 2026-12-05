import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';

import {
  apiTokenExtra,
  collectKeys,
  getRegisteredTool,
  jsonResponse,
  toolOutput,
  withStubbedFetch,
} from './tool-test.fixtures.js';

process.env.PRESSCART_API_URL = 'https://api.presscart.test';

const { registerFileTools } = await import('./files.js');

const ids = {
  fileId: '0f9f6c55-4f8c-4c55-9a0a-3a7c1b2d4e5f',
  fileId2: '6b2f4eb8-46db-4ef2-9c44-46b94a7049c7',
  folderId: '9d1e2f3a-4b5c-4d6e-8f70-819203a4b5c6',
  attachmentId: '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f',
};

const getTool = (name: string) => getRegisteredTool(registerFileTools, name);

test('upload_files posts multipart form data with files and optional folder_id', async () => {
  await withStubbedFetch(
    () =>
      jsonResponse({
        files: [{ id: ids.fileId, name: 'brief.pdf', folder_id: ids.folderId }],
      }),
    async calls => {
      const tool = getTool('upload_files');
      assert.equal(tool.config.annotations.readOnlyHint, false);
      assert.equal(tool.config.annotations.destructiveHint, false);

      const parsed = z.object(tool.config.inputSchema).parse({
        team_slug: 'raintech',
        folder_id: ids.folderId,
        files: [
          {
            file_name: 'brief.pdf',
            mime_type: 'application/pdf',
            content_base64: Buffer.from('%PDF-1.4 sample').toString('base64'),
          },
        ],
      });

      const result = await tool.handler(parsed, apiTokenExtra());

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'POST');
      assert.equal(calls[0]?.url.pathname, '/teams/raintech/files/upload');
      assert.ok(calls[0]?.body instanceof FormData);
      assert.equal(calls[0].body.get('folder_id'), ids.folderId);
      const uploaded = calls[0].body.get('files');
      assert.ok(uploaded instanceof File);
      assert.equal(uploaded.name, 'brief.pdf');

      const output = toolOutput(result);
      assert.deepEqual(output, {
        files: [{ id: ids.fileId, name: 'brief.pdf', folder_id: ids.folderId }],
      });
    }
  );
});

test('list_files forwards pagination, sort, search, and folder filters and strips sensitive fields', async () => {
  await withStubbedFetch(
    () =>
      jsonResponse({
        records: [
          {
            id: ids.fileId,
            name: 'press-kit.pdf',
            mime_type: 'application/pdf',
            size: 2048,
            folder_id: ids.folderId,
            uploader_email: 'user@example.com',
            access_token: 'secret-token',
          },
        ],
        total_records: 1,
        total_pages: 1,
        current_page: 1,
        next_page: null,
      }),
    async calls => {
      const tool = getTool('list_files');
      assert.equal(tool.config.annotations.readOnlyHint, true);

      const invalidSort = z.object(tool.config.inputSchema).safeParse({
        team_slug: 'raintech',
        sort_by: 'invalid_column',
      });
      assert.equal(invalidSort.success, false);

      const parsed = z.object(tool.config.inputSchema).parse({
        team_slug: 'raintech',
        limit: 20,
        page: 2,
        sort_by: 'created_at',
        order_by: 'desc',
        q: 'press-kit',
        folder_id: ids.folderId,
      });

      const result = await tool.handler(parsed, apiTokenExtra());

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'GET');
      assert.equal(calls[0]?.url.pathname, '/teams/raintech/files');
      assert.equal(calls[0]?.url.searchParams.get('limit'), '20');
      assert.equal(calls[0]?.url.searchParams.get('page'), '2');
      assert.equal(calls[0]?.url.searchParams.get('sort_by'), 'created_at');
      assert.equal(calls[0]?.url.searchParams.get('order_by'), 'desc');
      assert.equal(calls[0]?.url.searchParams.get('q'), 'press-kit');
      assert.equal(calls[0]?.url.searchParams.get('folder_id'), ids.folderId);

      const output = toolOutput(result);
      assert.equal(collectKeys(output).has('uploader_email'), false);
      assert.equal(collectKeys(output).has('access_token'), false);
      assert.deepEqual(output.records, [
        {
          id: ids.fileId,
          name: 'press-kit.pdf',
          mime_type: 'application/pdf',
          size: 2048,
          folder_id: ids.folderId,
        },
      ]);
    }
  );
});

test('get_file fetches one file by UUID and strips sensitive fields', async () => {
  await withStubbedFetch(
    () =>
      jsonResponse({
        id: ids.fileId,
        name: 'logo.png',
        mime_type: 'image/png',
        owner_email: 'owner@example.com',
        api_key: 'pc_live_secret',
      }),
    async calls => {
      const tool = getTool('get_file');
      assert.equal(tool.config.annotations.readOnlyHint, true);

      assert.equal(
        z.object(tool.config.inputSchema).safeParse({ team_slug: 'raintech', file_id: 'bad-id' })
          .success,
        false
      );

      const parsed = z.object(tool.config.inputSchema).parse({
        team_slug: 'raintech',
        file_id: ids.fileId,
      });
      const result = await tool.handler(parsed, apiTokenExtra());

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'GET');
      assert.equal(calls[0]?.url.pathname, `/teams/raintech/files/${ids.fileId}`);
      assert.deepEqual(toolOutput(result), {
        id: ids.fileId,
        name: 'logo.png',
        mime_type: 'image/png',
      });
    }
  );
});

test('delete_file archives a file via DELETE, returns wire shape { success: true }, and strips sensitive fields', async () => {
  await withStubbedFetch(
    () =>
      jsonResponse({
        success: true,
        deleted_by_email: 'owner@example.com',
      }),
    async calls => {
      const tool = getTool('delete_file');
      assert.equal(tool.config.annotations.readOnlyHint, false);
      assert.equal(tool.config.annotations.destructiveHint, true);

      const parsed = z.object(tool.config.inputSchema).parse({
        team_slug: 'raintech',
        file_id: ids.fileId,
      });
      const result = await tool.handler(parsed, apiTokenExtra());

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'DELETE');
      assert.equal(calls[0]?.url.pathname, `/teams/raintech/files/${ids.fileId}`);
      assert.deepEqual(toolOutput(result), { success: true });
    }
  );
});

test('move_files moves files to a folder or root (folder_id: null) and validates array bounds', async () => {
  await withStubbedFetch(
    () =>
      jsonResponse({
        moved_count: 2,
        contact_email: 'team@example.com',
      }),
    async calls => {
      const tool = getTool('move_files');
      assert.equal(tool.config.annotations.readOnlyHint, false);
      assert.equal(tool.config.annotations.destructiveHint, false);

      const schema = z.object(tool.config.inputSchema);
      assert.equal(
        schema.safeParse({ team_slug: 'raintech', file_ids: [], folder_id: null }).success,
        false
      );
      assert.equal(
        schema.safeParse({
          team_slug: 'raintech',
          file_ids: Array.from({ length: 51 }, () => ids.fileId),
          folder_id: null,
        }).success,
        false
      );

      const moveToFolder = schema.parse({
        team_slug: 'raintech',
        file_ids: [ids.fileId, ids.fileId2],
        folder_id: ids.folderId,
      });
      const folderResult = await tool.handler(moveToFolder, apiTokenExtra());

      const moveToRoot = schema.parse({
        team_slug: 'raintech',
        file_ids: [ids.fileId],
        folder_id: null,
      });
      const rootResult = await tool.handler(moveToRoot, apiTokenExtra());

      assert.equal(calls.length, 2);
      assert.equal(calls[0]?.method, 'POST');
      assert.equal(calls[0]?.url.pathname, '/teams/raintech/files/move');
      assert.deepEqual(JSON.parse(String(calls[0]?.body ?? '{}')), {
        file_ids: [ids.fileId, ids.fileId2],
        folder_id: ids.folderId,
      });

      assert.equal(calls[1]?.method, 'POST');
      assert.equal(calls[1]?.url.pathname, '/teams/raintech/files/move');
      const rootPayload = JSON.parse(String(calls[1]?.body ?? '{}')) as Record<string, unknown>;
      assert.equal('folder_id' in rootPayload, true);
      assert.deepEqual(rootPayload, {
        file_ids: [ids.fileId],
        folder_id: null,
      });

      assert.deepEqual(toolOutput(folderResult), { moved_count: 2 });
      assert.deepEqual(toolOutput(rootResult), { moved_count: 2 });
    }
  );
});

test('delete_attachment detaches an attachment via DELETE, returns wire shape { success: true }, and strips sensitive fields', async () => {
  await withStubbedFetch(
    () =>
      jsonResponse({
        success: true,
        customer_email: 'client@example.com',
      }),
    async calls => {
      const tool = getTool('delete_attachment');
      assert.equal(tool.config.annotations.readOnlyHint, false);
      assert.equal(tool.config.annotations.destructiveHint, true);

      assert.equal(
        z
          .object(tool.config.inputSchema)
          .safeParse({ team_slug: 'raintech', attachment_id: 'not-a-uuid' }).success,
        false
      );

      const parsed = z.object(tool.config.inputSchema).parse({
        team_slug: 'raintech',
        attachment_id: ids.attachmentId,
      });
      const result = await tool.handler(parsed, apiTokenExtra());

      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, 'DELETE');
      assert.equal(calls[0]?.url.pathname, `/teams/raintech/attachments/${ids.attachmentId}`);
      assert.deepEqual(toolOutput(result), { success: true });
    }
  );
});
