# Stock Signal Tracker data

Reads new quarterly reports and serious filings from the SEC every morning and stores them in `data/tracker.json`. The Google Sheet reads that file.

It holds public SEC data only. Your portfolio stays in the sheet.

Setup:
1. Push these files to a new **public** GitHub repository (the sheet must be able to read the file).
2. In Settings, Secrets and variables, Actions, add a repository secret named `CONTACT_EMAIL` with your email. The SEC asks automated readers for a contact.
3. Open the Actions tab, choose "Refresh SEC data", and press "Run workflow" once.
4. Type `your-name/your-repository` into Settings, cell C58, in the Google Sheet.
