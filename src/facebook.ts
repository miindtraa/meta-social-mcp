import { graphAll, graphDelete, graphGet, graphPost, graphUpload, ruploadBytes, ruploadUrl } from "./graph.js";
import { resolveAccount } from "./accounts.js";
import { directUrl, isUrl, readBytes, videoInput } from "./media.js";
import { logActivity, type PostSpec } from "./store.js";

export interface FbResult {
  status: "published" | "scheduled";
  platform: "facebook";
  id: string;
  permalink?: string;
  scheduledFor?: string;
}

function scheduleParams(at?: string) {
  if (!at) return { published: true };
  const t = Math.floor(Date.parse(at) / 1000);
  if (!Number.isFinite(t)) throw new Error(`Invalid schedule time: ${at}`);
  const delta = t - Date.now() / 1000;
  if (delta < 10 * 60 || delta > 29 * 86400) {
    throw new Error("Facebook native scheduling needs a time between 10 minutes and 29 days from now.");
  }
  return { published: false, scheduled_publish_time: t };
}

async function photoUpload(pageId: string, token: string, source: string, extra: Record<string, unknown>) {
  if (isUrl(source)) {
    const d = directUrl(source);
    if (!d.needsRehost) return graphPost(`${pageId}/photos`, { url: d.url, ...extra }, token);
  }
  const f = await readBytes(source);
  return graphUpload(`${pageId}/photos`, extra, { bytes: f.bytes, filename: f.filename, mime: f.mime }, token);
}

async function permalinkOf(id: string, token: string) {
  try {
    return (await graphGet(id, { fields: "permalink_url" }, token)).permalink_url as string;
  } catch {
    return undefined;
  }
}

export async function fbPublish(spec: PostSpec, scheduleAt?: string): Promise<FbResult> {
  const acc = await resolveAccount(spec.account);
  const t = acc.pageToken;
  const sched = scheduleParams(scheduleAt);
  const status = scheduleAt ? "scheduled" : "published";
  let id: string;
  let permalink: string | undefined;

  switch (spec.type) {
    case "text":
    case "link": {
      const r = await graphPost(`${acc.pageId}/feed`, { message: spec.caption, link: spec.link, ...sched }, t);
      id = r.id;
      break;
    }
    case "image":
    case "photos":
    case "carousel": {
      if (!spec.media.length) throw new Error("Add at least one photo.");
      if (spec.media.length === 1) {
        const r = await photoUpload(acc.pageId, t, spec.media[0].source, { caption: spec.caption, ...sched });
        id = r.post_id || r.id;
      } else {
        const ids: string[] = [];
        for (const m of spec.media) {
          const r = await photoUpload(acc.pageId, t, m.source, { published: false, temporary: !!scheduleAt });
          ids.push(r.id);
        }
        const r = await graphPost(
          `${acc.pageId}/feed`,
          { message: spec.caption, attached_media: ids.map((x) => ({ media_fbid: x })), ...sched },
          t,
        );
        id = r.id;
      }
      break;
    }
    case "video": {
      const v = await videoInput(spec.media[0].source);
      const params = { description: spec.caption, title: (spec.options as any)?.title, ...sched };
      const r = v.url
        ? await graphPost(`${acc.pageId}/videos`, { file_url: v.url, ...params }, t)
        : await graphUpload(`${acc.pageId}/videos`, params, { bytes: v.bytes!, filename: "video.mp4", mime: "video/mp4" }, t);
      id = r.id;
      break;
    }
    case "reel": {
      const start = await graphPost(`${acc.pageId}/video_reels`, { upload_phase: "start" }, t);
      const videoId = start.video_id as string;
      const uploadUrl = start.upload_url as string;
      const v = await videoInput(spec.media[0].source);
      if (v.url) await ruploadUrl(uploadUrl, v.url, t);
      else await ruploadBytes(uploadUrl, v.bytes!, t);
      await graphPost(
        `${acc.pageId}/video_reels`,
        {
          upload_phase: "finish",
          video_id: videoId,
          video_state: scheduleAt ? "SCHEDULED" : "PUBLISHED",
          description: spec.caption,
          scheduled_publish_time: (sched as any).scheduled_publish_time,
        },
        t,
      );
      id = videoId;
      break;
    }
    case "story": {
      const src = spec.media[0].source;
      const isVideo = /\.(mp4|mov|m4v)(\?|$)/i.test(src) || spec.media[0].kind === "video";
      if (isVideo) {
        const start = await graphPost(`${acc.pageId}/video_stories`, { upload_phase: "start" }, t);
        const v = await videoInput(src);
        if (v.url) await ruploadUrl(start.upload_url, v.url, t);
        else await ruploadBytes(start.upload_url, v.bytes!, t);
        const r = await graphPost(`${acc.pageId}/video_stories`, { upload_phase: "finish", video_id: start.video_id }, t);
        id = r.post_id || start.video_id;
      } else {
        const photo = await photoUpload(acc.pageId, t, src, { published: false });
        const r = await graphPost(`${acc.pageId}/photo_stories`, { photo_id: photo.id }, t);
        id = r.post_id || photo.id;
      }
      break;
    }
    default:
      throw new Error(`Unsupported Facebook post type: ${spec.type}`);
  }
  permalink = await permalinkOf(id, t);
  logActivity("publish", `facebook ${spec.type} ${id} ${status}`);
  return { status, platform: "facebook", id, permalink, scheduledFor: scheduleAt };
}

export async function fbListPosts(account: string | undefined, kind: "published" | "scheduled", limit: number) {
  const acc = await resolveAccount(account);
  const edge = kind === "scheduled" ? "scheduled_posts" : "published_posts";
  return graphAll(
    `${acc.pageId}/${edge}`,
    {
      fields:
        kind === "scheduled"
          ? "id,message,scheduled_publish_time,created_time,permalink_url"
          : "id,message,created_time,permalink_url,shares,reactions.summary(true).limit(0),comments.summary(true).limit(0)",
      limit: 25,
    },
    limit,
    acc.pageToken,
  ).then((rows) =>
    rows.map((p: any) => ({
      id: p.id,
      message: p.message,
      created: p.created_time,
      scheduledFor: p.scheduled_publish_time ? new Date(p.scheduled_publish_time * 1000).toISOString() : undefined,
      permalink: p.permalink_url,
      reactions: p.reactions?.summary?.total_count,
      comments: p.comments?.summary?.total_count,
      shares: p.shares?.count,
    })),
  );
}

export const FB_COMMENT_FIELDS = "id,message,from{id,name},created_time,like_count,comment_count,comments{id,message,from{id,name},created_time}";

export async function fbComments(account: string | undefined, objectId: string, limit: number) {
  const acc = await resolveAccount(account);
  return graphAll(`${objectId}/comments`, { fields: FB_COMMENT_FIELDS, limit: 50, filter: "toplevel" }, limit, acc.pageToken);
}

export async function fbInbox(account: string | undefined, posts: number, onlyUnanswered: boolean) {
  const acc = await resolveAccount(account);
  const list = await graphAll(`${acc.pageId}/published_posts`, { fields: "id,message,permalink_url,created_time", limit: posts }, posts, acc.pageToken);
  const out: any[] = [];
  for (const p of list) {
    const comments = await graphAll(`${p.id}/comments`, { fields: FB_COMMENT_FIELDS, limit: 50, filter: "toplevel" }, 200, acc.pageToken);
    for (const c of comments) {
      if (c.from?.id === acc.pageId) continue;
      const answered = (c.comments?.data || []).some((r: any) => r.from?.id === acc.pageId);
      if (onlyUnanswered && answered) continue;
      out.push({
        commentId: c.id,
        name: c.from?.name,
        userId: c.from?.id,
        text: c.message,
        at: c.created_time,
        answered,
        post: { id: p.id, hook: (p.message || "").split("\n")[0].slice(0, 140), permalink: p.permalink_url },
        dmStillPossible: Date.now() - Date.parse(c.created_time) < 7 * 864e5,
      });
    }
  }
  return out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

export async function fbReply(account: string | undefined, commentId: string, message: string) {
  const acc = await resolveAccount(account);
  return graphPost(`${commentId}/comments`, { message }, acc.pageToken);
}

export async function fbModerate(account: string | undefined, commentId: string, action: "hide" | "unhide" | "delete") {
  const acc = await resolveAccount(account);
  if (action === "delete") return graphDelete(commentId, {}, acc.pageToken);
  return graphPost(commentId, { is_hidden: action === "hide" }, acc.pageToken);
}

export const DEFAULT_PAGE_METRICS = [
  "page_media_view",
  "page_total_media_view_unique",
  "page_post_engagements",
  "page_follows",
  "page_daily_follows_unique",
  "page_daily_unfollows_unique",
  "page_views_total",
  "page_video_views",
];

export const DEFAULT_FB_POST_METRICS = [
  "post_media_view",
  "post_total_media_view_unique",
  "post_reactions_by_type_total",
  "post_clicks",
  "post_video_views",
  "post_video_avg_time_watched",
];
