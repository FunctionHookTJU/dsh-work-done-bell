/**
 * dsh-work-done-bell — CLIENT half.
 *
 * Hand-written in the loader envelope every shipped Web plugin is bundled
 * into: `window.__ModuleLoader__.load({ id, factory })`, where the factory
 * closes over the sanctioned `require` and exports a Cordis plugin. Nothing
 * here needs a bundler because the only module required is React.
 *
 * The browser half owns the two things a per-session agent cannot: a
 * frame-wide surface (`shell.overlay`, deliberately click-through so the
 * stack never blocks the app) and the on/off switch. It polls the host half's
 * JSON route for completions — the sanctioned direction is browser -> host,
 * so there is no push channel to wait on — and shows one toast per completion,
 * labelled with the session that finished.
 *
 * At most one poll runs per page regardless of how the overlay re-renders,
 * because the poll lives in a mount effect with an empty dependency list.
 */
window.__ModuleLoader__.load({
	id: 'dsh-work-done-bell',
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

		let React = require('react');

		const STATE_URL = '/dsh-work-done-bell/state';
		const ENABLED_URL = '/dsh-work-done-bell/enabled';
		const POLL_MS = 1000;
		const TOAST_MS = 9000;
		const MAX_TOASTS = 4;

		const CSS = [
			'.dsh-wdb-stack{position:fixed;right:16px;bottom:16px;z-index:60;',
			'display:flex;flex-direction:column;align-items:flex-end;gap:8px;pointer-events:none;',
			'font:400 13px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif}',
			'.dsh-wdb-toast{pointer-events:auto;min-width:200px;max-width:320px;padding:10px 12px;',
			'border-radius:10px;border:1px solid var(--dsw-alias-border-l1);',
			'background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);',
			'box-shadow:0 6px 24px rgba(0,0,0,.18);animation:dsh-wdb-in .18s ease-out}',
			'.dsh-wdb-toast[data-kind="error"]{border-color:var(--dsw-alias-state-error-primary)}',
			'.dsh-wdb-title{font-weight:600}',
			'.dsh-wdb-sub{margin-top:2px;color:var(--dsw-alias-label-secondary);font-size:12px;word-break:break-all}',
			'.dsh-wdb-switch{pointer-events:auto;display:flex;align-items:center;gap:6px;padding:5px 10px;',
			'border-radius:999px;border:1px solid var(--dsw-alias-border-l1);',
			'background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-secondary);',
			'font:inherit;font-size:12px;cursor:pointer;opacity:.72;transition:opacity .15s ease}',
			'.dsh-wdb-switch:hover{opacity:1}',
			'.dsh-wdb-switch[data-on="true"]{color:var(--dsw-alias-brand-primary)}',
			'.dsh-wdb-dot{width:7px;height:7px;border-radius:50%;background:currentColor;flex:none}',
			'@keyframes dsh-wdb-in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}',
		].join('');

		/** @param {unknown} id @returns {string} a short, readable session handle. */
		function shortSession(id) {
			if (typeof id !== 'string') return '';
			return id.length <= 16 ? id : '…' + id.slice(-12);
		}

		/** The bottom-right stack: completion toasts plus the persistent switch. */
		function WorkDoneBell() {
			const [enabled, setEnabled] = React.useState(true);
			const [toasts, setToasts] = React.useState([]);
			const revRef = React.useRef(0);

			React.useEffect(() => {
				let stopped = false;
				const tick = () => {
					fetch(STATE_URL + '?since=' + revRef.current, { headers: { accept: 'application/json' } })
						.then((res) => (res.ok ? res.json() : null))
						.then((data) => {
							if (stopped || data === null || data === undefined) return;
							if (typeof data.rev === 'number') revRef.current = data.rev;
							setEnabled(data.enabled !== false);
							if (Array.isArray(data.events) && data.events.length > 0) {
								const fresh = data.events.map((event) => ({
									rev: event.rev,
									sessionId: String(event.sessionId),
									kind: event.kind === 'error' ? 'error' : 'ok',
								}));
								setToasts((prev) => prev.concat(fresh).slice(-MAX_TOASTS));
							}
						})
						.catch(() => {});
				};
				tick();
				const timer = setInterval(tick, POLL_MS);
				return () => {
					stopped = true;
					clearInterval(timer);
				};
			}, []);

			// Retire the oldest toast once the queue has settled for TOAST_MS.
			React.useEffect(() => {
				if (toasts.length === 0) return undefined;
				const timer = setTimeout(() => setToasts((prev) => prev.slice(1)), TOAST_MS);
				return () => clearTimeout(timer);
			}, [toasts.length]);

			const toggle = () => {
				const next = !enabled;
				setEnabled(next);
				fetch(ENABLED_URL, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ on: next }),
				})
					.then((res) => (res.ok ? res.json() : null))
					.then((data) => {
						if (data !== null && data !== undefined && typeof data.enabled === 'boolean') setEnabled(data.enabled);
					})
					.catch(() => {});
			};

			const children = toasts.map((toast) =>
				React.createElement(
					'div',
					{ key: 'toast-' + toast.rev, className: 'dsh-wdb-toast', 'data-kind': toast.kind },
					React.createElement(
						'div',
						{ className: 'dsh-wdb-title' },
						toast.kind === 'error' ? '这一轮以错误结束' : '工作完成',
					),
					React.createElement('div', { className: 'dsh-wdb-sub' }, shortSession(toast.sessionId)),
				),
			);

			children.push(
				React.createElement(
					'button',
					{
						key: 'switch',
						type: 'button',
						className: 'dsh-wdb-switch',
						'data-on': enabled ? 'true' : 'false',
						onClick: toggle,
						title: enabled ? '完成后提示音与弹窗已开启，点击静音' : '已静音，点击恢复',
					},
					React.createElement('span', { className: 'dsh-wdb-dot' }),
					React.createElement('span', null, enabled ? '完成提示已开' : '完成提示已关'),
				),
			);

			return React.createElement('div', { className: 'dsh-wdb-stack' }, children);
		}

		const inject = ['slots'];

		/** @param {import('@deepseek-ai/cordis').Context} ctx - the plugin's own context. */
		function apply(ctx) {
			// A failure in this half must cost a toast, never the page: a client
			// module that throws while applying takes the boot graph down with it.
			try {
				ctx.effect(() => {
					const tag = document.createElement('style');
					tag.setAttribute('data-dsh-work-done-bell', '');
					tag.textContent = CSS;
					document.head.appendChild(tag);
					return () => tag.remove();
				});
			} catch (error) {
				console.error('[work-done-bell] stylesheet insertion failed', error);
			}

			try {
				ctx.slots.inject('shell.overlay', () =>
					ctx.slots.register(
						{ name: 'shell.overlay', id: 'work-done-bell', label: () => 'work-done-bell' },
						WorkDoneBell,
					),
				);
			} catch (error) {
				console.error('[work-done-bell] shell.overlay registration failed', error);
			}
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	},
});
