# YouTube

The same connector also runs the Miindtraa YouTube channel: 15 tools starting with `youtube_`. Cost: none. It uses Google's official YouTube Data API v3 and Analytics API.

## Connect it (once)

1. Take the connector URL and change `/mcp/` to `/youtube/setup/`. Open that address in a browser. Keep it private, like the connector URL.
2. Follow the page: make a Google Cloud project, turn on the two YouTube APIs, publish the app (otherwise Google signs you out every 7 days), create a Web application client and paste its ID and secret into the page.
3. Press **Save and connect YouTube**, pass Google's "not verified" warning (it is your own private app), tick every permission and choose the Miindtraa channel.
4. In Claude: "Run youtube_status".

If Google refuses the redirect address, make a **Desktop app** client instead and tick that box on the page.

## What runs by itself

Upload from a Drive link, title, description, chapters, tags, category, language, thumbnail, playlists, captions, schedule, first comment, translations, comment replies and moderation, analytics.

## What needs Chrome

YouTube has no API for **cards, end screens, a Short's related video or pinning a comment**. `youtube_publish` takes the plan for these and stores them as Studio tasks. Claude does them in the user's Chrome (signed in to YouTube Studio, computer on), then marks them done with `youtube_studio_tasks`.

## Flow for one video

1. Final video and thumbnail in Google Drive, shared "Anyone with the link".
2. `youtube_publish` with `visibility: private`.
3. `youtube_captions` download for the timed transcript. Write the description and chapters from it.
4. Show the user the full package. On a clear yes: `youtube_video_update` with `visibility: scheduled` and `publish_at`.
5. `youtube_studio_tasks` in Chrome for cards and the end screen, before it goes live.
6. After it goes live, the first comment posts itself. Pin it in Chrome.

## Notes for developers

- `src/youtube.ts` (sign-in, API, resumable uploads, job runner), `src/youtube-tools.ts` (tools), `src/youtube-web.ts` (setup page), `test/youtube.mjs`.
- Data: `data/youtube-auth.json` (sign-in, mode 600) and `data/youtube.json` (jobs and Studio tasks). Neither is in git.
- An upload interrupted by a restart continues where it stopped and never makes a second video.
- Videos cannot be deleted through these tools, on purpose.

## Sending a file from the computer

`PUT https://<server>/youtube/file/<MCP_PATH_SECRET>?name=video.mp4` with the file as the body returns `{source}`. Pass that `source` to `youtube_publish`. The file is moved into the upload and removed afterwards; unused files are removed after 3 days.
