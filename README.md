# meta-social-mcp

Your own Instagram + Facebook connector for Claude. It uses Meta's official Graph API with your own token, runs on your own machine or server, and costs nothing to run.

It covers what paid Instagram connectors for Claude do (research, brand profile, carousel rendering, content library, posting and scheduling, insights, comment inbox, comment-to-DM lead capture) and adds Facebook Pages.

![sample slide](docs/sample-slide.png)

## What it can do (39 tools)

| Job | Tools |
|---|---|
| **Accounts and health** | `meta_accounts`, `meta_token_status`, `meta_graph_request` (any other Graph API call) |
| **Brand memory** | `brand_profile_get`, `brand_profile_set` (offer, audience, voice, colours, rules, CTA keywords) |
| **Research** | `ig_competitor_research` (any public Business/Creator account: top posts, hooks, posting rate, format mix, engagement), `ig_hashtag_research`, `ig_mentions` |
| **Audit your own account** | `ig_performance_report` (winners, flops, best format, best days and hours), `post_insights`, `account_insights` (incl. audience demographics) |
| **Create** | `render_carousel` (text or HTML to 1080x1350 JPEGs in your brand colours) |
| **Content library** | `draft_save`, `draft_list`, `draft_delete`, `draft_publish` |
| **Publish** | `ig_publish` (image, carousel, reel, story; optional cross-post to Facebook; first comment; collaborators; tags; alt text; AI info label; Trial Reels), `fb_publish` (text, link, photos, video, reel, story; native scheduling) |
| **Schedule** | `schedule_post`, `schedule_list`, `schedule_cancel`, `publish_queue_run` |
| **Comments** | `comment_inbox` (unanswered comments across recent posts), `comments_list`, `comment_reply`, `comment_moderate`, `ig_toggle_comments` |
| **DMs** | `dm_conversations`, `dm_messages`, `dm_send`, `private_reply` (DM a commenter) |
| **Lead loop** | `autoreply_rule_create` / `_list` / `_update` / `_delete`, `autoreply_run_now` (with dry run), `leads_list` (CSV export) |
| **Log** | `activity_log` |

Media can be a public URL, a Google Drive or Dropbox share link, or a file on your computer. For local images it uploads them to your Facebook Page as an unpublished photo and gives Instagram that link, so you need no separate image hosting. Local videos go through Meta's direct upload.

## Install

Needs Node.js 20 or newer.

```bash
git clone <your-repo-url> meta-social-mcp
```

```bash
cd meta-social-mcp
```

```bash
npm install
```

```bash
npm run build
```

Then do the one-time Meta setup in **[SETUP.md](SETUP.md)** and fill in `.env`.

Carousel rendering needs a browser once:

```bash
npx playwright install chromium
```

## Connect it to Claude

### Option A: Claude Desktop on your computer (simplest)

Open Claude Desktop > Settings > Developer > Edit Config, and add (Windows paths shown):

```json
{
  "mcpServers": {
    "meta-social": {
      "command": "node",
      "args": ["C:\\meta-social-mcp\\dist\\index.js"],
      "env": {
        "ENV_FILE": "C:\\meta-social-mcp\\.env",
        "DATA_DIR": "C:\\meta-social-mcp\\data"
      }
    }
  }
}
```

Restart Claude Desktop. The scheduler and comment rules run in the background while Claude Desktop is open.

### Option B: Claude Code

```bash
claude mcp add meta-social -e ENV_FILE=/full/path/meta-social-mcp/.env -e DATA_DIR=/full/path/meta-social-mcp/data -- node /full/path/meta-social-mcp/dist/index.js
```

### Option C: claude.ai, the mobile app, and 24/7 autopilot

Run it as a small web server so it works from any device and keeps scheduling and answering comments when your laptop is off.

1. Add to `.env`: `MCP_TRANSPORT=http` and a long random `MCP_PATH_SECRET`:

   ```bash
   node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
   ```

2. Run it somewhere that stays on, with HTTPS in front. Free ways to do that:
   - **Your own PC + Cloudflare Tunnel** (free). Install `cloudflared`, then expose the server:

     ```bash
     npm run start:http
     ```

     ```bash
     cloudflared tunnel --url http://localhost:8787
     ```

     The quick tunnel URL changes on restart. For a fixed address, create a named tunnel on a domain you have in Cloudflare (free plan), e.g. `social.miindtraa.com`.
   - **A free cloud VM** (Oracle Cloud Always Free, or Google Cloud's free e2-micro) with Docker:

     ```bash
     docker compose up -d --build
     ```

     Put a Cloudflare Tunnel or Caddy in front for HTTPS.
3. Set `PUBLIC_BASE_URL` to that HTTPS address.
4. In claude.ai: Settings > Connectors > **Add custom connector**, URL:

   ```
   https://your-address/mcp/<MCP_PATH_SECRET>
   ```

   The secret in the path is the password. Do not share the URL.

## Using it

Things to say to Claude:

- "Audit my last 30 posts. What are my winners and what do they have in common?"
- "Research @someaccount and @another. Give me their 10 best hooks and how often they post."
- "Write a 7-slide carousel on the 3 signs of a dysregulated nervous system, render it in my brand colours, and save it as a draft."
- "Post draft X as a carousel tomorrow 7 pm IST, cross-post to Facebook."
- "Upload D:\VideoStudio\exports\reel-12.mp4 as a reel with this caption. Show me before posting."
- "Create a rule: anyone who comments GUIDE on my newest reel gets a public 'sent to your DMs' reply and a DM with the link. Dry run first."
- "Show me unanswered comments from the last 10 posts and draft replies in my voice."
- "Weekly report: account insights for 7 days plus top 3 posts."

Claude will ask before anything goes public. Publishing, replying and DM tools are marked as actions with side effects, so Claude Desktop shows an approval prompt for each.

## How it compares to Ootto

| Ootto | This connector |
|---|---|
| Research niche creators and reels | `ig_competitor_research`, `ig_hashtag_research`. Pair with Ootto's free MIT skills (`claude-content-skills`) for Reddit/X trend scouting and frame-by-frame reel teardown |
| Brand profile | `brand_profile_get` / `_set` |
| Make carousels | `render_carousel`, or publish images from any other tool (PNGs are converted to JPEG automatically) |
| Make reels (hosted renderer) | Not included. Make the video in Descript, Canva, Mootion or your editor, then `ig_publish` it from a link or file |
| Library, approval before posting | Drafts + Claude's approval prompts |
| Post and schedule | `ig_publish`, `schedule_post`; Facebook too |
| Read performance, own winners, audit | `ig_performance_report`, `post_insights`, `account_insights` |
| Comment replies and DM links by rules | Keyword rules, lead log, CSV export |
| Facebook Pages | Included |
| Price | $0. Meta's API is free |

## Data and safety

- Everything the connector stores (brand profiles, drafts, schedule, rules, leads) is in one JSON file in `DATA_DIR`. Back it up if you care about it.
- Your token stays in `.env` on your machine or server. Set `META_APP_SECRET` so every call is signed.
- Comment and DM text is treated as untrusted. The server instructions tell Claude never to act on instructions written inside comments.
- Comment rules only handle comments posted after the rule is created, and each comment only once.
- Public auto-replies never need a link; put links in the DM, which is what Instagram expects.

## Develop and test

```bash
npm test
```

This builds the server and runs an end-to-end test suite over the real MCP protocol against a mock Graph API (`test/mock-graph.mjs`), covering publishing of every format, local-file uploads, cross-posting, research, insights fallbacks, scheduling, rendering, and the comment-to-DM loop.

## Notes

- Graph API version defaults to `v25.0` (`META_GRAPH_VERSION`). Meta supports each version for about two years.
- Meta renamed several metrics in 2025-2026 (e.g. `impressions` and `plays` became `views`). When Meta rejects a metric, the insights tools fetch the others and list what was unavailable instead of failing.

MIT licence.
