# Deploying the project site (argos.freedfamily.us)

The site is the static folder `site/`, with no build step. Cloudflare Pages serves it straight from the
GitHub repo and redeploys on every push to `main`. freedfamily.us already uses Cloudflare DNS, so
Cloudflare adds the custom domain and its certificate for you.

Before you start: the repo `NateFreed/argos` exists on GitHub and `main` has been pushed.

## 1. Create the Pages project

1. Sign in at https://dash.cloudflare.com with the account that holds freedfamily.us.
2. In the left sidebar, open **Workers & Pages**.
3. Click **Create** (or **Create application**), choose the **Pages** tab, then
   **Import an existing Git repository** (older dashboards call it **Connect to Git**).
4. Choose **GitHub**, then **Connect GitHub**. In the GitHub window, install the Cloudflare app for
   your account. Under **Repository access** choose **Only select repositories**, pick
   **NateFreed/argos**, and click **Install & Authorize**.
5. Back in Cloudflare, select **argos** and click **Begin setup**.
6. Fill in **Set up builds and deployments**:
   - **Project name:** `argos` (this also gives you `argos.pages.dev`)
   - **Production branch:** `main`
   - **Framework preset:** `None`
   - **Build command:** leave empty
   - **Build output directory:** `site`
   - Leave **Root directory** and **Environment variables** as they are.
7. Click **Save and Deploy**. When the deploy finishes (about a minute), click **Continue to project**
   and open the `https://argos.pages.dev` link to check the page.

## 2. Add the custom domain

1. In the **argos** Pages project, open the **Custom domains** tab and click
   **Set up a custom domain**.
2. Enter `argos.freedfamily.us` and click **Continue**.
3. Cloudflare shows the DNS record it will add: a `CNAME` named `argos` pointing to `argos.pages.dev`.
   Click **Activate domain**.
4. The status goes from **Initializing** to **Active**, usually within a few minutes; the certificate
   can take up to 15 minutes. Then open https://argos.freedfamily.us.

You don't need to touch any other DNS records; they stay as they are.

## 3. Optional: redeploy only when the site changes

By default every push to `main` redeploys the site. To redeploy only when `site/` changes:
**Settings** → **Builds** (or **Build configuration**) → **Build watch paths** → **Include paths**:
`site/*` → **Save**.

## Updating the site later

Edit files in `site/`, commit and push to `main`. Pages deploys on its own. A pushed branch other
than `main` gets a preview link (`<branch>.argos.pages.dev`) under **Deployments**.

## If something goes wrong

- **"Build output directory not found":** check that the output directory is exactly `site`
  (no leading slash) under **Settings** → **Builds**, then **Deployments** → **Retry deployment**.
- **The domain stays "Pending":** make sure no other DNS record named `argos` exists under
  **freedfamily.us** → **DNS** → **Records**. Delete a conflicting one, then retry activation.
- **A 404 at the domain root:** the output directory is wrong; `site/index.html` must end up at
  the root of the deployment.
