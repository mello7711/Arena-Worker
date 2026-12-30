// Task metadata comes from the calling agent; do not infer a user's task from page text.
globalThis.createArenaTaskGrouper = function (chrome) {
  const colors = new Set(['grey','blue','red','yellow','green','pink','purple','cyan','orange']);
  let queue = Promise.resolve();
  function label(options, tab) {
    let task = String(options.task || options.name || '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!task) {
      let host = ''; try { host = new URL(options.url || tab.url || '').hostname; } catch {}
      task = /github\.com$/.test(host) ? 'GitHub 项目' : /bilibili\.com$/.test(host) ? '视频浏览' : /(^|\.)(bing|google)\./.test(host) ? '网页搜索' : host || '浏览任务';
    }
    task = Array.from(task).slice(0, 32).join('');
    let icon = options.icon === false ? '' : String(options.icon || '').trim();
    if (!icon && options.icon !== false && !/\p{Extended_Pictographic}/u.test(task)) {
      if (/搜索|调研|查找/.test(task)) icon = '🔎';
      else if (/GitHub|代码|项目|修复/i.test(task)) icon = '🛠';
      else if (/文档|教程|资料/.test(task)) icon = '📚';
      else if (/视频|哔哩/.test(task)) icon = '📺';
    }
    return (icon && !task.startsWith(icon) ? Array.from(icon).slice(0, 4).join('') + ' ' : '') + task;
  }
  async function group(ids, options = {}) {
    const work = async () => {
      if (!ids.length || ids.some(id => !Number.isInteger(id) || id <= 0)) throw new Error('分组需要有效的 tabId');
      const tabs = await Promise.all(ids.map(id => chrome.tabs.get(id)));
      const tab = tabs[0];
      if (tabs.some(t => t.windowId !== tab.windowId || !!t.incognito !== !!tab.incognito)) throw new Error('同一分组的标签必须在同一个浏览器窗口');
      const title = label(options, tab);
      const key = JSON.stringify([tab.windowId, !!tab.incognito, options.taskId || title]);
      const saved = (await chrome.storage.session.get('arenaTaskGroups')).arenaTaskGroups || {};
      let existing;
      if (Number.isInteger(saved[key])) {
        try { existing = await chrome.tabGroups.get(saved[key]); } catch {}
        if (existing?.windowId !== tab.windowId) existing = null;
      }
      if (existing) {
        await chrome.tabs.group({tabIds: ids, groupId: existing.id});
        return {groupId: existing.id, name: existing.title, count: ids.length};
      }
      const id = await chrome.tabs.group({tabIds: ids});
      await chrome.tabGroups.update(id, {title, color: colors.has(options.color) ? options.color : 'purple'});
      saved[key] = id;
      await chrome.storage.session.set({arenaTaskGroups: saved});
      return {groupId: id, name: title, count: ids.length};
    };
    const result = queue.then(work);
    queue = result.catch(() => {});
    return result;
  }
  return {group};
};
