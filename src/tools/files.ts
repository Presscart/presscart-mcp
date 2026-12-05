import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import {
  createPresscartApiClient,
  requirePermission,
  type ServerOptions,
} from '../utils/tool-context.js';
import { buildUploadFormData, ACCEPTED_UPLOAD_MIME_TYPES } from '../utils/file-upload.js';
import { sanitizeSensitiveFields } from '../utils/sensitive-fields.js';
import { jsonResult } from '../utils/tool-result.js';
import { teamRoute } from '../utils/team-routes.js';
import { additiveWriteTool, readOnlyTool, replaceTool, updateTool } from './metadata.js';
import { CANONICAL_TOOL_OUTPUT_SCHEMAS } from './output-schemas.js';
import { paginationSchema, teamSlugSchema, uuidSchema } from './schemas.js';

const uploadMimeTypeSchema = z.enum(ACCEPTED_UPLOAD_MIME_TYPES);
const fileSortBySchema = z.enum([
  'id',
  'name',
  'file_key',
  'size',
  'mime_type',
  'folder_id',
  'created_at',
  'updated_at',
]);

export function registerFileTools(server: McpServer, options: ServerOptions) {
  server.registerTool(
    'upload_files',
    {
      title: 'Upload Files',
      description:
        'Upload 1-5 files to the team media library. Supports JPG, JPEG, PNG, PDF, DOC, and DOCX. Use this before tools that need a file_id, such as upload_campaign_questionnaire or upload_article with file_attachment.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        folder_id: uuidSchema.optional(),
        files: z
          .array(
            z.object({
              file_name: z.string().trim().min(1),
              mime_type: uploadMimeTypeSchema,
              content_base64: z
                .string()
                .trim()
                .min(1)
                .describe('Base64 file contents. Data URL prefixes are accepted.'),
            })
          )
          .min(1)
          .max(5),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.upload_files,
      annotations: additiveWriteTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'files.create');
      const api = createPresscartApiClient(extra, options);
      const formData = buildUploadFormData(input.files, input.folder_id);
      const response = await api.postForm(teamRoute(input.team_slug, '/files/upload'), formData);
      return jsonResult(response);
    }
  );

  server.registerTool(
    'list_files',
    {
      title: 'List Files',
      description:
        'List files in the team media library, optionally filtered by filename search or folder_id. Use this to find file_id values before calling get_file, move_files, delete_file, or attaching files to campaigns and articles. Call list_folders first if folder_id is unknown.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        ...paginationSchema,
        sort_by: fileSortBySchema.optional(),
        order_by: z.enum(['asc', 'desc']).optional(),
        q: z.string().trim().min(1).optional().describe('Search files by filename.'),
        folder_id: uuidSchema.optional(),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.list_files,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'files.lists');
      const api = createPresscartApiClient(extra, options);
      const response = await api.get(teamRoute(input.team_slug, '/files'), {
        limit: input.limit,
        page: input.page,
        sort_by: input.sort_by,
        order_by: input.order_by,
        q: input.q,
        folder_id: input.folder_id,
      });
      return jsonResult(sanitizeSensitiveFields(response));
    }
  );

  server.registerTool(
    'get_file',
    {
      title: 'Get File',
      description:
        'Fetch metadata and details for one file in the team media library by UUID. Call list_files first if file_id is unknown.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        file_id: uuidSchema,
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.get_file,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'files.read');
      const api = createPresscartApiClient(extra, options);
      const response = await api.get(teamRoute(input.team_slug, `/files/${input.file_id}`));
      return jsonResult(sanitizeSensitiveFields(response));
    }
  );

  server.registerTool(
    'delete_file',
    {
      title: 'Delete File',
      description:
        'Archive (soft-delete) a team file from the media library. Confirm with the user before calling. To detach an attachment from a resource without deleting the underlying file, use delete_attachment instead.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        file_id: uuidSchema,
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.delete_file,
      annotations: replaceTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'files.delete');
      const api = createPresscartApiClient(extra, options);
      const response = await api.delete(teamRoute(input.team_slug, `/files/${input.file_id}`));
      return jsonResult(sanitizeSensitiveFields(response));
    }
  );

  server.registerTool(
    'move_files',
    {
      title: 'Move Files',
      description:
        'Move 1 to 50 team files into a destination folder, or pass folder_id: null to move them to the root media library. Call list_files and list_folders first if file_ids or folder_id are unknown.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        file_ids: z.array(uuidSchema).min(1).max(50),
        folder_id: uuidSchema
          .nullable()
          .describe('Destination folder UUID, or null to move files to the root library.'),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.move_files,
      annotations: updateTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'files.update');
      const api = createPresscartApiClient(extra, options);
      const response = await api.post(teamRoute(input.team_slug, '/files/move'), {
        file_ids: input.file_ids,
        folder_id: input.folder_id,
      });
      return jsonResult(sanitizeSensitiveFields(response));
    }
  );

  server.registerTool(
    'delete_attachment',
    {
      title: 'Delete Attachment',
      description:
        'Detach a file attachment from its resource without deleting the underlying file from the team media library. Confirm with the user before calling. Use delete_file to archive the underlying file itself.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        attachment_id: uuidSchema,
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.delete_attachment,
      annotations: replaceTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'files.delete');
      const api = createPresscartApiClient(extra, options);
      const response = await api.delete(
        teamRoute(input.team_slug, `/attachments/${input.attachment_id}`)
      );
      return jsonResult(sanitizeSensitiveFields(response));
    }
  );
}
