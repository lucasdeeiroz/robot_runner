# Settings Page

The global configuration hub for Robot Runner, managing everything from binary paths to AI credentials.

### Key Features

- **Profile Management:** Create isolated configurations (e.g., 'Local Environment', 'CI Environment') and switch between them instantly. Import/Export setups to share with your team.
- **Path Configurations:** Define where your `Automation Root`, `Appium Binary`, `Log Output`, and `Screenshots` are stored.
- **Integrations:** Configure connections to external tools like Jira, Azure DevOps, and TestLink for automated reporting.
- **AI Providers:** Inject API keys for Gemini, Claude, or OpenAI. Select preferred models and test integrations.
- **Appearance & Network:** Toggle Dark/Light mode, change Appium Host/Port, and configure global UI behaviors.

### How to Use
Accessible via the gear icon in the sidebar. Remember that any change to Paths requires you to verify them; the UI provides check-icons to validate if the provided paths exist.

### Account Sync

Sign in with Google to use the same profiles on **Desktop** and **Web**.

1. Sign in with the same Google account on each device.
2. Open **Settings > Profiles** and check the **Account sync** card. Changes are sent automatically after a few seconds.
3. Use the switch on the card to turn sync off on that device only.

- **What syncs:** profiles, their settings and logos (up to about 220 KB per image), saved ADB commands, exploration settings and Checkup filters. The active profile is chosen on each device.
- **What stays on the device:** API keys, tokens, webhook URLs and headers, folder paths and zoom. Fill these in once per device.
- **Do not put passwords in tool arguments or saved commands**, because those fields are synced.
- **First sync:** if a profile was already customized on both sides (beyond language, appearance and usage mode), the account version is kept and the local one becomes a copy ending in **(local)**.
- **Switching accounts:** sync pauses until you choose **Add them to this account** or **Use this account's data**.
