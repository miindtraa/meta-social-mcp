# Run it 24/7 for free, no laptop needed

When you're done, your connector lives on a small always-on server and you use it from **claude.ai on the web or the Claude phone app**:

- Scheduled posts go out on time and keyword comments get answered with a DM, even when your laptop is off.
- The server updates itself every night from GitHub. You never need to log into it.
- Cost: **$0**. The server is on Oracle Cloud's Always Free plan, and Meta's API is free.

Time needed, once: about 45 minutes. Do the steps in order.

---

## Step 1. Get your Meta token (about 30 minutes)

Follow **[SETUP.md](SETUP.md)**, steps 1 to 4. At the end you have a long token starting with `EAA...`. Keep it in a private note for Step 2.

## Step 2. Create the free server (about 15 minutes)

**2.1 Sign up.** Go to <https://www.oracle.com/cloud/free/> and create an account.
- **Home region:** pick **India West (Mumbai)** or **India South (Hyderabad)**. This can't be changed later.
- Oracle asks for a card to verify you're a real person. Always Free resources are not charged.

**2.2 Start a new server.** In the Oracle console open the menu ☰, then **Compute > Instances > Create instance**. Name it `meta-social`.

**2.3 Pick the machine.** In "Image and shape" click **Edit**.
- **Image:** Change image > **Ubuntu** > **Canonical Ubuntu 24.04**.
- **Shape:** Change shape > **Ampere** > **VM.Standard.A1.Flex**, with **1 OCPU and 6 GB memory**. It must say "Always Free-eligible".
- If Oracle says "Out of capacity", choose **Specialty and previous generation > VM.Standard.E2.1.Micro** instead. It's smaller but works.

**2.4 Networking.** Leave the defaults: a new virtual cloud network, a public subnet, and **Assign a public IPv4 address = Yes**.

**2.5 SSH keys.** Choose **Generate a key pair for me** and click **Save private key**. Keep that file somewhere safe. It's only needed for repairs.

**2.6 The install script.** Click **Show advanced options > Management**, choose **Paste cloud-init script**, and paste this. Fill in the two lines marked FILL IN:

```bash
#!/bin/bash
export META_ACCESS_TOKEN='FILL IN: your Meta token from Step 1'
export MCP_PATH_SECRET='FILL IN: the secret Claude gave you'
export META_APP_SECRET=''
export DEFAULT_ACCOUNT='miindtraa'
export TZ_NAME='Asia/Kolkata'
export HOME=/root APP_DIR=/opt/meta-social-mcp
curl -fsSL https://raw.githubusercontent.com/miindtraa/meta-social-mcp/main/deploy/install.sh | bash > /var/log/meta-social-install.log 2>&1
```

Keep the quote marks around the token and the secret. `MCP_PATH_SECRET` is a long random password for your connector. Claude gave you one; if you need a new one, ask Claude for "a 48-character random hex secret".

**2.7 Create it.** Click **Create**. When the instance page shows "Running", copy the **Public IP address**, for example `140.245.12.34`.

**2.8 Open the web ports.** On the instance page, click the **subnet** link (under Primary VNIC). Then go to **Security > Default Security List > Add Ingress Rules** and enter:
- Source CIDR: `0.0.0.0/0`
- IP Protocol: `TCP`
- Destination Port Range: `80,443`

Click **Add Ingress Rules**.

## Step 3. Wait about 15 minutes, then check

The server installs itself. Work out your server's address by taking the public IP and replacing the dots with dashes:

```
IP 140.245.12.34   ->   https://140-245-12-34.sslip.io
```

Open `https://140-245-12-34.sslip.io/health` (with your own numbers) in a browser. When it shows `{"ok":true}`, the server is live.

Your **connector URL** is that address plus `/mcp/` plus your secret:

```
https://140-245-12-34.sslip.io/mcp/YOUR_SECRET
```

Treat this URL like a password. Anyone who has it can post as you.

## Step 4. Connect it to Claude (2 minutes)

1. On **claude.ai** go to **Settings > Connectors > Add custom connector**.
2. Name: `Miindtraa Social`. URL: your connector URL. Click **Add**.
3. In a new chat, open the tools menu and make sure **Miindtraa Social** is switched on.
4. Ask Claude: **"Run meta_token_status and meta_accounts."** You should see @miindtraa, your Page, and "expires: never".

The connector also appears in the Claude phone app automatically.

## Step 5. Use it from anywhere

**Where your media lives:** put finished reels and images in a Google Drive folder shared as **Anyone with the link can view**. Canva, Descript and Dropbox export links also work. Claude can share a Drive file for you with the Google Drive connector.

**Set up once:**
- "Save my brand profile: [what you sell, audience, voice, colours, banned words, CTA keywords]."
- "Create a comment rule: anyone who comments NQH on my posts gets the reply 'Sent you a DM 💌' and a DM with [link]. Dry run first."

**Weekly:**
- "Audit my last 30 posts. What do my winners have in common? Best day and hour to post?"
- "Research @account1 and @account2: their 10 best hooks and how often they post."
- "Plan next week: 3 reels, 2 carousels, in my voice, based on what's winning."

**Making and posting:**
- "Write a 7-slide carousel on [topic], render it in my brand colours, show me slide 1, then save it as a draft."
- "Make a carousel design in Canva for this, export it, and schedule it for Thursday 7 pm IST on Instagram and Facebook."
- "Post the reel in my Drive folder 'Ready to post' named reel-12 as a Trial Reel tomorrow at 8 pm, with this caption. Show me first."

**Daily, 2 minutes on your phone:**
- "Show me unanswered comments and draft replies in my voice. Send the ones I approve."
- "Who became a lead this week? Export them as CSV."

Claude always shows you what it's about to post or send and waits for your yes.

---

## Good to know

**Keep Oracle from reclaiming the server.** Oracle may reclaim Always Free servers that sit mostly idle for 7 days. To prevent that, upgrade the account to **Pay As You Go** (Billing > Upgrade). You still pay nothing as long as you only use Always Free resources, so keep just this one server.

**Updates are automatic.** Every night at 08:47 India time the server pulls the latest code from `github.com/miindtraa/meta-social-mcp` and restarts if something changed. Improvements you make with Claude Code on that repo reach the server the next morning.

**Your data** (brand profile, drafts, schedule, rules, leads) is in `/opt/meta-social-mcp/data/store.json` on the server.

**If the health page never loads**, check step 2.8, then go to the instance page and click **Reboot**.

**Repairs or a new token.** Open **Cloud Shell** (the `>_` icon at the top right of the Oracle console). Upload your private key from step 2.5 using the Cloud Shell menu, then run these one at a time:

```bash
chmod 600 ssh-key-*.key
```

```bash
ssh -i ssh-key-*.key ubuntu@YOUR_PUBLIC_IP
```

```bash
sudo bash /opt/meta-social-mcp/deploy/install.sh --reconfigure
```

The last command asks for the new token and keeps your connector URL the same. To see what the server is doing, run `sudo bash /opt/meta-social-mcp/deploy/logs.sh` instead.

**If Oracle signup doesn't work for you**, any small Ubuntu server works the same way (Hetzner or DigitalOcean, about $4 to $6 a month). Paste the same script into their "User data" box when you create the server, then follow steps 3 and 4.
