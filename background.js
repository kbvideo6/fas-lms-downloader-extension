'use strict';

const APP_PAGE = 'app.html';

/**
 * Open or focus the dedicated extension dashboard tab when the toolbar icon is clicked.
 */
chrome.action.onClicked.addListener(async () => {
  const appUrl = chrome.runtime.getURL(APP_PAGE);
  try {
    const existingTabs = await chrome.tabs.query({ url: appUrl });
    if (existingTabs.length > 0) {
      const targetTab = existingTabs[0];
      if (typeof targetTab.windowId === 'number') {
        await chrome.windows.update(targetTab.windowId, { focused: true });
      }
      if (typeof targetTab.id === 'number') {
        await chrome.tabs.update(targetTab.id, { active: true });
      }
      return;
    }
    await chrome.tabs.create({ url: appUrl });
  } catch (err) {
    console.error('Failed to open/focus dashboard tab:', err);
    await chrome.tabs.create({ url: appUrl });
  }
});
