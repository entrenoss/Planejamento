// Service worker só do painel admin (escopo admin.html): mostra os avisos de pedido e, ao clicar,
// abre ou traz para a frente a aba do painel. Não intercepta nenhuma requisição do site.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const url = event.notification.data?.url || 'admin.html';
  event.waitUntil((async () => {
    const tabs = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const panel = tabs.find(tab => new URL(tab.url).pathname.endsWith('/admin.html'));
    if (panel) {
      panel.postMessage({ type: 'abrir-pedidos' });
      return panel.focus();
    }
    return self.clients.openWindow(url);
  })());
});
