# Setup: get your own Meta access (one time, about 30 minutes, free)

This connector talks to Meta's official Graph API with a token that belongs to you. No middleman, no subscription. You need to do these steps once.

## 1. Check your accounts

- Your Instagram account must be **Professional** (Business or Creator). In the Instagram app: Settings > Account type and tools.
- It must be **linked to your Facebook Page**. In Meta Business Suite: Settings > Business assets > Instagram accounts. You already have this through Meta Business Suite.
- For DMs: in the Instagram app go to Settings > Messages and story replies > Message controls > Connected tools and turn on **Allow access to messages**.

## 2. Create your own Meta app

1. Go to <https://developers.facebook.com/apps> and click **Create app**.
2. Pick the use case **Other**, then app type **Business**.
3. Name it something like `Miindtraa Social` and attach it to your **Business portfolio** (the same one that owns your Page).
4. In the app dashboard, add these products:
   - **Instagram** (choose "API setup with Facebook login")
   - **Messenger** (needed for Instagram DMs and Facebook Messenger)
5. Copy the **App secret** from App settings > Basic. It goes in `META_APP_SECRET`.

## 3. Create a System User (gives you a token that never expires)

1. Open <https://business.facebook.com/settings> and go to Users > **System users**.
2. Click **Add**, give it a name (e.g. `claude-connector`), role **Admin**.
3. Click **Assign assets** and give it **Full control** of:
   - your Facebook Page(s)
   - your Instagram account(s)
   - your new app

## 4. Generate the token

On the system user, click **Generate new token**:

- App: the app from step 2
- Token expiration: **Never**
- Permissions: tick all of these

| Permission | What it unlocks |
|---|---|
| `instagram_basic` | Read your profile and posts, competitor lookups |
| `instagram_content_publish` | Post images, carousels, reels, stories |
| `instagram_manage_comments` | Read, reply, hide, delete comments |
| `instagram_manage_insights` | Views, reach, saves, audience data |
| `instagram_manage_messages` | DMs and comment-to-DM |
| `pages_show_list` | Find your Pages |
| `pages_read_engagement` | Read Page posts and comments |
| `pages_manage_posts` | Post to your Facebook Page |
| `pages_manage_engagement` | Reply to and hide Facebook comments |
| `pages_read_user_content` | Read comments from visitors |
| `pages_messaging` | Messenger DMs |
| `read_insights` | Facebook Page insights |
| `business_management` | Access assets owned by your business |

Copy the token. Treat it like a password.

## 5. Put it in `.env`

```bash
cp .env.example .env
```

Then fill in `META_ACCESS_TOKEN`, `META_APP_SECRET`, `DEFAULT_ACCOUNT` and `TIMEZONE`.

## 6. Check it works

Ask Claude: **"Run meta_token_status and meta_accounts."** You should see your Page, `@miindtraa`, the granted permissions, and "expires: never".

---

## What works straight away vs what needs Meta's review

Your app can stay in **Development mode** for everything that touches only your own accounts:

- publishing, scheduling, cross-posting
- insights, performance reports
- reading and replying to comments, hiding and deleting them
- competitor lookups (Business Discovery)

Two things usually need **Advanced Access** through Meta's App Review. App Review is free; it just takes some paperwork and a few days:

1. **DMs to the public**, including the comment-to-DM lead loop. In Development mode Meta only delivers messages to people who have a role on your app. Test with your own second account first (add it as a Tester under App roles).
2. **Hashtag search** needs the "Instagram Public Content Access" feature.

For the review you'll need: a privacy policy URL (a page on miindtraa.com is fine), Business Verification of your portfolio, and a short screen recording of the connector doing the thing you ask for. Ask for Advanced Access on `instagram_manage_messages`, `pages_messaging`, and Instagram Public Content Access.

## Limits Meta sets (not this connector)

- 100 API-published Instagram posts per rolling 24 hours (`meta_token_status` shows your usage). Carousels count as one.
- Carousels: 2 to 10 items.
- Captions: 2,200 characters, 30 hashtags, 20 mentions (checked before posting).
- Private replies to a comment: one per comment, within 7 days.
- Normal DM replies: within 24 hours of their last message (7 days with `human_agent` when you are typing it yourself).
- Hashtag lookups: 30 unique hashtags per 7 days.
- Instagram posts cannot be deleted through the API. Delete them in the app.

## What competitor research can and cannot see

Meta's Business Discovery API (normally works on Standard Access for your own account, no App Review) reads **public Business and Creator accounts**: profile, followers, and every post's caption, likes, comments, views and timestamp, plus the video or image file unless the reel uses licensed music.

It cannot see, for anyone (Ootto included): other accounts' reach, saves, shares or watch time, their stories, or personal and private accounts. The connector measures momentum instead, by checking tracked accounts every 4 hours. For a competitor's story, screen-record it on your phone and run `analyze_video` on the Drive link.
