const notificationBell = document.querySelector('.masthead-notifications');
if (notificationBell) {
  const list = notificationBell.querySelector('.masthead-notification-list');
  const toggle = notificationBell.querySelector('summary');
  let socket;

  function markRead() {
    if (notificationBell.open && list.querySelector('[data-unread]') && socket?.readyState === WebSocket.OPEN) {
      socket.send('notifications.read');
    }
  }

  function watchNotifications() {
    const url = new URL('/ws/notifications', location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    socket = new WebSocket(url);
    socket.addEventListener('message', event => {
      const notice = JSON.parse(event.data);
      if (notice.type !== 'notifications.list') return;
      list.replaceChildren(...notice.items.map(item => {
        const row = document.createElement('li');
        row.textContent = item.message;
        row.toggleAttribute('data-unread', item.unread);
        return row;
      }));
      toggle.setAttribute('aria-label', list.querySelector('[data-unread]')
        ? 'Notifications, unread updates' : 'Notifications');
      markRead();
    });
    socket.addEventListener('close', event => {
      if (event.code !== 1008) setTimeout(watchNotifications, 3000);
    });
  }

  document.addEventListener('click', event => {
    if (notificationBell.open && !notificationBell.contains(event.target)) notificationBell.open = false;
  }, true);
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !notificationBell.open || event.defaultPrevented) return;
    notificationBell.open = false;
    if (notificationBell.contains(document.activeElement)) toggle.focus();
  });
  notificationBell.addEventListener('toggle', markRead);
  watchNotifications();
}
