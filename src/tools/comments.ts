import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

import {
  createPresscartApiClient,
  requirePermission,
  type ServerOptions,
} from '../utils/tool-context.js';
import { appendQueryFilters, type QueryParams } from '../utils/query-filters.js';
import { jsonResult } from '../utils/tool-result.js';
import { encodePathSegment } from '../utils/url-segments.js';
import { additiveWriteTool, readOnlyTool, replaceTool, updateTool } from './metadata.js';
import { CANONICAL_TOOL_OUTPUT_SCHEMAS } from './output-schemas.js';
import { paginationSchema, sortSchema, teamSlugSchema, uuidSchema } from './schemas.js';

const COMMENT_ID_PATTERN = /^[^\s/\\?#%&=\u0000-\u001f\u007f]+$/;

const commentIdSchema = z
  .string()
  .trim()
  .min(1)
  .regex(
    COMMENT_ID_PATTERN,
    'comment_id must not contain whitespace, control characters, or / \\ ? # % & ='
  )
  .refine(id => !/^\.+$/.test(id), {
    message: 'comment_id must not consist only of dots (path traversal)',
  });

const commentEntityTypeSchema = z
  .string()
  .trim()
  .min(1)
  .describe('Entity type being commented on. For article comments, use article.');

const mentionUsersSchema = z
  .array(uuidSchema)
  .optional()
  .describe('User IDs to mention in the comment.');

export function registerCommentTools(server: McpServer, options: ServerOptions) {
  server.registerTool(
    'list_comments',
    {
      title: 'List Article Comments',
      description:
        'List comments for one specific article. Requires article_id; if the user has not identified an article, first call an article listing tool such as list_campaign_articles or list_publisher_articles, or ask which article they mean. Returns total_records, root comments, and replies by default, so do not call a separate count tool or repeatedly call this unless the user asks to refresh or after a comment mutation.',
      inputSchema: z.object({
        article_id: uuidSchema,
        is_internal: z.boolean().optional(),
        parent_comment_id: z.string().trim().min(1).optional(),
        search: z.string().trim().min(1).optional(),
        include_replies: z.boolean().optional(),
        ...paginationSchema,
        ...sortSchema,
        include_archived: z.boolean().optional(),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.list_comments,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'comments.lists');
      const api = createPresscartApiClient(extra, options);
      const { article_id, is_internal, parent_comment_id, search, ...query } = input;

      const response = await api.get(
        articleCommentRoute(article_id),
        appendQueryFilters(
          {
            limit: query.limit,
            page: query.page,
            sort_by: query.sort_by,
            order_by: query.order_by,
            include_archived: query.include_archived,
          } as QueryParams,
          {
            is_internal,
            parent_comment_id,
            search,
            include_replies: query.include_replies ?? true,
          }
        )
      );
      return jsonResult(response);
    }
  );

  server.registerTool(
    'create_comment',
    {
      title: 'Create Article Comment',
      description:
        'Create a comment or reply on one specific article. Requires article_id; if the user has not identified an article, first call an article listing tool such as list_campaign_articles or list_publisher_articles, or ask which article they want to comment on. Pass parent_comment_id to reply to an existing comment. The tool accepts plain comment_text and formats it for the application.',
      inputSchema: z.object({
        article_id: uuidSchema,
        comment_text: z.string().trim().min(1),
        is_internal: z.boolean().optional(),
        parent_comment_id: z.string().trim().min(1).nullable().optional(),
        mention_user_ids: mentionUsersSchema,
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.create_comment,
      annotations: additiveWriteTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'comments.create');
      const api = createPresscartApiClient(extra, options);
      const response = await api.post(
        articleCommentRoute(input.article_id),
        {
          ...buildCommentContent(input.comment_text),
          is_internal: input.is_internal ?? false,
          parent_comment_id: input.parent_comment_id ?? null,
          mentions: toMentions(input.mention_user_ids),
        }
      );
      return jsonResult(response);
    }
  );

  server.registerTool(
    'update_comment',
    {
      title: 'Update Comment',
      description:
        'Update one of the current user comments on one specific article. Requires article_id; if the user has not identified an article, first call an article listing tool or ask which article they mean. Only the original comment author can update it. Pass comment_text when changing the body, and pass is_internal when changing visibility.',
      inputSchema: z.object({
        article_id: uuidSchema,
        comment_id: commentIdSchema,
        comment_text: z.string().trim().min(1).optional(),
        is_internal: z.boolean().optional(),
        mention_user_ids: mentionUsersSchema,
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.update_comment,
      annotations: updateTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'comments.update');
      if (input.comment_text === undefined && input.is_internal === undefined) {
        throw new Error('Provide comment_text or is_internal to update a comment.');
      }

      const commentId = encodeCommentIdSegment(input.comment_id);
      const api = createPresscartApiClient(extra, options);
      const response = await api.put(
        articleCommentRoute(input.article_id, `/${commentId}`),
        {
          ...(input.comment_text ? buildCommentContent(input.comment_text) : {}),
          ...(input.is_internal === undefined ? {} : { is_internal: input.is_internal }),
          mentions: toMentions(input.mention_user_ids),
        }
      );
      return jsonResult(response);
    }
  );

  server.registerTool(
    'archive_comment',
    {
      title: 'Archive Comment',
      description:
        'Archive one of the current user comments on one specific article. Requires article_id; if the user has not identified an article, first call an article listing tool or ask which article they mean. This soft-deletes the comment in the application and should only be used after the user confirms.',
      inputSchema: z.object({
        article_id: uuidSchema,
        comment_id: commentIdSchema,
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.archive_comment,
      annotations: replaceTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'comments.delete');
      const commentId = encodeCommentIdSegment(input.comment_id);
      const api = createPresscartApiClient(extra, options);
      const response = await api.delete(
        articleCommentRoute(input.article_id, `/${commentId}/archive`)
      );
      return jsonResult(response);
    }
  );

  server.registerTool(
    'get_comment_mention_suggestions',
    {
      title: 'Get Comment Mention Suggestions',
      description:
        'Find users that can be mentioned on an article comment. Use this before create_comment or update_comment when the user wants to mention someone by name.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        article_id: uuidSchema,
        search: z.string().trim().min(1).optional(),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.get_comment_mention_suggestions,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'comments.read');
      const api = createPresscartApiClient(extra, options);
      const response = await api.get(commentRoute('/mentions/suggestions'), {
        article_id: input.article_id,
        team_slug: input.team_slug,
        search: input.search,
      });
      return jsonResult(response);
    }
  );

  server.registerTool(
    'list_comment_mentions',
    {
      title: 'List Comment Mentions',
      description:
        'List comment mentions for the current user. Use this only for unread or recent mention notifications, not for reading article comments. To read article comments, use list_comments.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        is_read: z.boolean().optional(),
        entity_type: commentEntityTypeSchema.optional(),
        entity_id: uuidSchema.optional(),
        limit: z.number().int().positive().max(100).optional(),
        page: z.number().int().positive().optional(),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.list_comment_mentions,
      annotations: readOnlyTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'comments.read');
      const api = createPresscartApiClient(extra, options);
      const response = await api.get(commentRoute('/mentions/me'), {
        slug: input.team_slug,
        limit: input.limit,
        page: input.page,
        is_read: input.is_read,
        entity_type: input.entity_type,
        entity_id: input.entity_id,
      });
      return jsonResult(response);
    }
  );

  server.registerTool(
    'mark_comment_mentions_read',
    {
      title: 'Mark Comment Mentions Read',
      description:
        'Mark current-user comment mentions as read. Provide either comment_ids, or both entity_type and entity_id.',
      inputSchema: z.object({
        team_slug: teamSlugSchema,
        comment_ids: z.array(uuidSchema).min(1).optional(),
        entity_type: commentEntityTypeSchema.optional(),
        entity_id: uuidSchema.optional(),
      }),
      outputSchema: CANONICAL_TOOL_OUTPUT_SCHEMAS.mark_comment_mentions_read,
      annotations: updateTool,
    },
    async (input, extra) => {
      requirePermission(extra, options, 'comments.update');
      const hasCommentIds = Boolean(input.comment_ids?.length);
      const hasEntityType = Boolean(input.entity_type);
      const hasEntityId = Boolean(input.entity_id);
      const hasAnyEntityField = hasEntityType || hasEntityId;
      const hasBothEntityFields = hasEntityType && hasEntityId;

      const validCommentIdsMode = hasCommentIds && !hasAnyEntityField;
      const validEntityMode = !hasCommentIds && hasBothEntityFields;

      if (!validCommentIdsMode && !validEntityMode) {
        throw new Error('Provide either comment_ids, or both entity_type and entity_id.');
      }

      const api = createPresscartApiClient(extra, options);
      const response = await api.post(
        commentRoute('/mentions/mark-read'),
        {
          comment_ids: input.comment_ids,
          entity_type: input.entity_type,
          entity_id: input.entity_id,
        },
        { slug: input.team_slug }
      );
      return jsonResult(response);
    }
  );
}

function encodeCommentIdSegment(commentId: string): string {
  if (!COMMENT_ID_PATTERN.test(commentId.trim())) {
    throw new Error('Invalid comment_id.');
  }

  return encodePathSegment(commentId, 'comment_id', { trim: true });
}

function commentRoute(path = '') {
  return `/comments${path}`;
}

function articleCommentRoute(articleId: string, path = '') {
  return `/articles/${encodeURIComponent(articleId)}/comments${path}`;
}

function buildCommentContent(commentText: string) {
  const trimmed = commentText.trim();

  return {
    content: {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: trimmed }],
        },
      ],
    },
    content_html: `<p>${escapeHtml(trimmed)}</p>`,
  };
}

function toMentions(userIds: string[] | undefined) {
  return (userIds ?? []).map(user_id => ({ user_id }));
}

function escapeHtml(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
