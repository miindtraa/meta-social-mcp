# Miindtraa Social vs Ootto

Checked against every page in ootto.ai's sitemap on 28 November 2026 (product, pricing, connector, voice clone, done-for-you guide, refund policy, 89 blog posts) and Ootto's open-source repos.

## What Ootto is
A hosted reel studio plus an Instagram connector. You give it your website; it writes a brand profile, emails an audit, plans reels from what works in your niche, renders them (60+ animated styles, your footage, a cloned voice, AI avatars), and posts the ones you approve. The connector at `mcp.ootto.ai/mcp` exposes 8 tool groups: Research, Ideas, Your brand, Make a reel or carousel, Change a reel, Schedule or post, Your performance, Comments.

Price: $10/week (16 reels, 1 brand) or $48/month (100 reels, credits for avatars) in your own Claude; $199 or $499/month done for you. Avatar clips cost extra credits (42 credits per 5 seconds). It posts to Instagram, YouTube and TikTok, **not Facebook**.

## Side by side

| Ootto | Miindtraa Social | Notes |
|---|---|---|
| Brand from your website | `brand_from_website` + `brand_profile_set` | Reads home, about, services, pricing, FAQ pages, colours, fonts and socials |
| Emailed growth audit | `growth_audit` | Live, on your real numbers: bio and link gaps, cadence, CTA use, winners vs flops and their hooks, best format, day and hour, up to 5 competitors |
| Research: creators and reels in your niche | `competitor_track`, `competitor_report`, `hook_bank`, `competitor_posts`, `ig_hashtag_research` | Tracks peers every 4 hours: follower growth per week, views in the first 24 h, breakouts, their comment keywords and hashtags. Ootto shows a snapshot; this keeps history |
| (niche research) | `viral_radar`, `niche_discover` | Breakouts across every tracked account (3x+ their usual, rising fast in the first 48-72 h, or reaching far beyond their followers) with shared hook patterns; finds new accounts from peers' mentions and collabs |
| Reels "scored" before export | `hook_score` | 1-10 against your own winners and flops and the niche: CTA-first, 'If you...' openings, near-repeats, copying a competitor, missing CTA keyword, medical-claim wording |
| (not offered) | `comment_mining` | Your comments sorted into questions, buying intent, pain points, objections, praise; recurring questions grouped with counts; ideas only where 2+ real comments asked; the phrases the audience repeats, verbatim |
| `story-audit` skill (open source) | `hook_audit` | Your hooks grouped by opening shape (inner thought, doubt-first, story, listicle, 'If you...', CTA-first...), reposts folded, medians and the exception count, the worst hook to rewrite |
| Reads a reel's hook, script, structure | `analyze_post`, `analyze_video` | Frames of the first 3 seconds, cut pacing, words per second, timestamped transcript (Hindi and English, free local model), every carousel slide |
| (not offered) | `story_report` | Your own stories' exits, taps and sequence retention, saved before Instagram deletes them after 24 h |
| Ideas from what works | Claude + `growth_audit` + the autopilot skill | Built on your own winners, not only the niche |
| B-roll reels and trial testing | `render_broll_reel`, `trial_batch_create`, `trial_report` | Drive footage cut into text-on-B-roll reels, posted as Trial Reels with Instagram music, ranked after 48-72 h |
| Make a reel | `render_reel` | Animated words, highlight chips, counters, lists, CTA pill, logos on frame 0, your colours and font, over footage or images, music and voiceover. Unlimited, no credits |
| Make a carousel | `render_carousel` (or Canva connector) | JPEG, Instagram-ready |
| Change a reel | Ask Claude; it re-renders | Earlier renders are kept |
| 60+ reel styles | 3 styles (bold, dark, clean) + any background footage | Fewer styles; more can be added to `src/reel.ts` |
| Edits your own footage, cut-outs, synced captions | Descript connector (Underlord) | You already have Descript |
| Voice clone | Descript or ElevenLabs voice, passed to `render_reel` as `voiceover` | Ootto includes it in the price |
| AI avatars / AI double | Your existing clone-founder workflow (HeyGen-style) as `background_video` | Ootto charges credits per clip |
| Library and approval | Drafts + Claude asks before anything posts | |
| Schedule or post (Instagram) | `ig_publish`, `schedule_post`, `draft_publish` | Image, carousel, reel, story, Trial Reels, AI label, collaborators, tags, first comment |
| Books at your best time | `schedule_post` with `run_at: "best"` | From your own results, never double-books |
| Facebook | `fb_publish`, cross-post with `also_facebook` | **Ootto does not post to Facebook** |
| YouTube Shorts, TikTok | Not yet | Possible later; both need their own app approval |
| Your performance | `ig_performance_report`, `post_insights`, `account_insights` | Views, reach, saves, shares, watch time, skip rate, demographics |
| Comments: reply and DM | `comment_inbox`, `comment_reply`, `private_reply`, `dm_send`, moderation | Instagram and Facebook |
| Comment keyword to DM | `autoreply_rule_create` and friends | Runs on the server every 3 minutes, both platforms, CSV of leads |
| Works in Claude, ChatGPT, Cursor, Grok | Any assistant that accepts a custom MCP URL | |
| Price | **$0** | Meta's API is free; the server is Oracle Always Free |

## Where Ootto is still ahead, honestly
1. **Polish and range of the renderer.** 60+ designed styles and real footage editing. Ours has three clean styles; pair it with Descript or Canva for footage-heavy reels.
2. **Voice and avatar built in.** Ours uses the tools you already pay for (Descript, your clone workflow) and passes their output in.
3. **YouTube and TikTok posting.**
4. **DMs to the public work on day one** because Ootto's Meta app already passed review. Ours needs your own free App Review once.

## Where Miindtraa Social is ahead
- Facebook Page publishing, comments, Messenger and comment-to-DM.
- Real audits on your numbers: winners vs flops, best day and hour, save and share rates, demographics.
- No reel limits, no credits, no subscription, your data on your own server.
- Your own voice and offer skills (amaey-voice, growth-engine) drive every word.

## Ootto's open-source repos (github.com/Ootto-AI), checked 30 November 2026

| Repo | What it is | What we took or why not |
|---|---|---|
| claude-virality-skill | The hook rules from @jayantcreates.ai's 262 posts: frame 0 moves, recognisable, claim lands at 1.2-1.6 s, works on mute, about the viewer | Its 8-point first-3-seconds checklist now comes back from `hook_score` for every reel. Its "say you" finding is tested on our own data in `hook_audit` instead of assumed (on @miindtraa, "you" in the first line has sat with the flops) |
| claude-story-audit | Group your own hooks by the shape of the first line, medians not means, and the exception count | Built in as `hook_audit`, with Miindtraa's own shapes (inner thought, doubt-first, story) |
| claude-content-skills (55 skills) | hook-mining (pattern buckets and power words), comment-mining, trend-spotter, going-viral, ab-hook-tester, viral-hook-writer, reel-analyzer and more | Hook patterns and power words now tag every hook in `hook_bank`, `viral_radar` and `hook_score`; remix rule (keep the pattern, swap only the charged words) is in the server instructions and the autopilot skill. comment-mining's "recurring questions with counts" and "their words" are in `comment_mining`. The rest are prompt skills our own skills (amaey-voice, amaey-reels-os, growth-engine) already cover in Miindtraa's voice |
| ootto-watch | Download any video, frames + transcript on one timeline | Same job as `analyze_post` / `analyze_video`, which already run on the server with Hindi and English transcripts |
| claude-instagram-autopilot | Composio + agent-reach + Remotion + a GitHub Action | Our connector does the posting, research and rendering itself on your own server, with Facebook too |
| claude-figma-stack | Figma plugin + a GitHub Actions comment-to-DM monitor | Our comment-to-DM rules run on the server every 3 minutes for Instagram and Facebook |
| claude-lead-skills, -inbox-, -support-, -scheduling-, -invoice-, -reporting-skills, claude-agent-blueprint | Generic small-business prompt skills | Not social-media tools; Miindtraa's own sales and nurture skills are more specific |
