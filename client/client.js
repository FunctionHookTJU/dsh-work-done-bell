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
 * labelled with the workspace name and session title that finished.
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
		const VOLUME_URL = '/dsh-work-done-bell/volume';
		const PREVIEW_URL = '/dsh-work-done-bell/preview';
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
			'.dsh-wdb-sub{margin-top:2px;color:var(--dsw-alias-label-secondary);font-size:12px;overflow-wrap:anywhere;word-break:break-word}',
			'.dsh-wdb-switch{pointer-events:auto;display:flex;align-items:center;gap:6px;padding:5px 10px;',
			'border-radius:999px;border:1px solid var(--dsw-alias-border-l1);',
			'background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-secondary);',
			'font:inherit;font-size:12px;cursor:pointer;opacity:.72;transition:opacity .15s ease}',
			'.dsh-wdb-switch:hover{opacity:1}',
			'.dsh-wdb-switch[data-on="true"]{color:var(--dsw-alias-brand-primary)}',
			'.dsh-wdb-dot{width:7px;height:7px;border-radius:50%;background:currentColor;flex:none}',
			'.dsh-wdb-settings{pointer-events:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:12px;',
			'padding:14px 16px;margin:16px 0;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}',
			'.dsh-wdb-settings-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-bottom:10px}',
			'.dsh-wdb-settings-title{font-weight:600;font-size:13px}',
			'.dsh-wdb-settings-desc{margin-top:2px;color:var(--dsw-alias-label-secondary);font-size:12px}',
			'.dsh-wdb-settings-value{font-variant-numeric:tabular-nums;font-weight:600;color:var(--dsw-alias-brand-primary);font-size:13px}',
			'.dsh-wdb-volume{display:block;width:100%;accent-color:var(--dsw-alias-brand-primary);cursor:pointer}',
			'.dsh-wdb-volume:disabled{cursor:default;opacity:.5}',
			'.dsh-wdb-settings-actions{display:flex;align-items:center;gap:10px;margin-top:10px}',
			'.dsh-wdb-preview{display:inline-flex;align-items:center;justify-content:center;min-height:28px;padding:0 12px;',
			'border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);',
			'color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer}',
			'.dsh-wdb-preview:hover:not(:disabled){border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary)}',
			'.dsh-wdb-preview:disabled{opacity:.5;cursor:default}',
			'.dsh-wdb-settings-status{font-size:12px;color:var(--dsw-alias-label-secondary)}',
			'.dsh-wdb-settings-status[data-state="error"]{color:var(--dsw-alias-state-error-primary)}',
			'@keyframes dsh-wdb-in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}',
		].join('');

		/** @param {unknown} id @returns {string} a short, readable session handle. */
		function shortSession(id) {
			if (typeof id !== 'string') return '';
			return id.length <= 16 ? id : '…' + id.slice(-12);
		}

		/**
		 * The toast's second line: workspace name and session title, joined by a
		 * middle dot. The short session id is only a compatibility fallback when
		 * both names are unavailable.
		 * @param {{workspaceTitle?: unknown, sessionTitle?: unknown, sessionId?: unknown}} toast
		 * @returns {string}
		 */
		function toastContext(toast) {
			const workspace = typeof toast.workspaceTitle === 'string' ? toast.workspaceTitle.trim() : '';
			const session = typeof toast.sessionTitle === 'string' ? toast.sessionTitle.trim() : '';
			const parts = [];
			if (workspace !== '') parts.push(workspace);
			if (session !== '') parts.push(session);
			if (parts.length > 0) return parts.join(' · ');
			return shortSession(toast.sessionId);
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
									workspaceTitle: typeof event.workspaceTitle === 'string' ? event.workspaceTitle : '',
									sessionTitle: typeof event.sessionTitle === 'string' ? event.sessionTitle : '',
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
					React.createElement(
						'div',
						{ className: 'dsh-wdb-sub', title: toastContext(toast) },
						toastContext(toast),
					),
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

		/** @param {unknown} value @returns {number} a 0-100 integer. */
		function clampPercent(value) {
			const number = Number(value);
			if (!Number.isFinite(number)) return 100;
			return Math.max(0, Math.min(100, Math.round(number)));
		}

		/** Settings-page control for the completion cue volume. */
		function VolumeControl() {
			const [volume, setVolume] = React.useState(100);
			const [ready, setReady] = React.useState(false);
			const [status, setStatus] = React.useState('');
			const [previewing, setPreviewing] = React.useState(false);
			const savedRef = React.useRef(100);
			const seqRef = React.useRef(0);
			const mountedRef = React.useRef(true);

			React.useEffect(() => {
				mountedRef.current = true;
				fetch(STATE_URL, { headers: { accept: 'application/json' } })
					.then((res) => (res.ok ? res.json() : null))
					.then((data) => {
						if (!mountedRef.current) return;
						const current = clampPercent(data && typeof data.volume === 'number' ? data.volume : 100);
						savedRef.current = current;
						setVolume(current);
						setReady(true);
					})
					.catch(() => {
						if (mountedRef.current) setReady(true);
					});
				return () => {
					mountedRef.current = false;
				};
			}, []);

			// Auto-save after the slider settles; the host validates and commits
			// into the volatile Config reference, so it survives a restart.
			React.useEffect(() => {
				if (!ready || volume === savedRef.current) return undefined;
				const seq = ++seqRef.current;
				setStatus('saving');
				const timer = setTimeout(() => {
					fetch(VOLUME_URL, {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify({ volume }),
					})
						.then((res) => (res.ok ? res.json() : null))
						.then((data) => {
							if (!mountedRef.current || seq !== seqRef.current) return;
							if (data !== null && data !== undefined && typeof data.volume === 'number') {
								savedRef.current = data.volume;
								setVolume(data.volume);
								setStatus('saved');
							} else {
								setStatus('error');
							}
						})
						.catch(() => {
							if (mountedRef.current && seq === seqRef.current) setStatus('error');
						});
				}, 300);
				return () => clearTimeout(timer);
			}, [volume, ready]);

			const preview = () => {
				if (!ready || previewing || volume <= 0) return;
				setPreviewing(true);
				fetch(PREVIEW_URL, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ volume }),
				})
					.then((res) => (res.ok ? res.json() : null))
					.then((data) => {
						if (mountedRef.current && (data === null || data === undefined || data.ok !== true)) setStatus('error');
					})
					.catch(() => {
						if (mountedRef.current) setStatus('error');
					})
					.finally(() => {
						if (mountedRef.current) setPreviewing(false);
					});
			};

			const statusText =
				status === 'saving'
					? '保存中…'
					: status === 'saved'
						? '已保存'
						: status === 'error'
							? '操作失败，请重试'
							: '';

			return React.createElement(
				'section',
				{ className: 'dsh-wdb-settings', 'aria-label': '完成提示音音量' },
				React.createElement(
					'div',
					{ className: 'dsh-wdb-settings-head' },
					React.createElement(
						'div',
						null,
						React.createElement('div', { className: 'dsh-wdb-settings-title' }, '完成提示音音量'),
						React.createElement(
							'div',
							{ className: 'dsh-wdb-settings-desc' },
							'任务完成后播放的提示音音量，调整后自动保存。',
						),
					),
					React.createElement('span', { className: 'dsh-wdb-settings-value' }, volume + '%'),
				),
				React.createElement('input', {
					type: 'range',
					className: 'dsh-wdb-volume',
					min: 0,
					max: 100,
					step: 1,
					value: volume,
					disabled: !ready,
					'aria-label': '完成提示音音量',
					onChange: (event) => setVolume(clampPercent(event.target.value)),
				}),
				React.createElement(
					'div',
					{ className: 'dsh-wdb-settings-actions' },
					React.createElement(
						'button',
						{
							type: 'button',
							className: 'dsh-wdb-preview',
							disabled: !ready || previewing || volume <= 0,
							onClick: preview,
						},
						previewing ? '试听中…' : '试听',
					),
					React.createElement(
						'span',
						{ className: 'dsh-wdb-settings-status', 'data-state': status, role: 'status' },
						statusText,
					),
				),
			);
		}

		/** Renders on this bundle's Plugins detail page, under its Settings tab. */
		function VolumeSettings(props) {
			const subject = props === undefined || props === null ? undefined : props.subject;
			const pkg =
				subject !== undefined && subject !== null && subject.kind === 'bundle' ? subject.pkg : undefined;
			if (pkg === undefined || pkg === null || pkg.name !== 'dsh-work-done-bell') return null;
			return React.createElement(VolumeControl);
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

			try {
				ctx.slots.inject('plugins.bundle.settings', () =>
					ctx.slots.register(
						{
							name: 'plugins.bundle.settings',
							id: 'work-done-bell-volume',
							order: 10,
							label: () => '完成提示音',
						},
						VolumeSettings,
					),
				);
			} catch (error) {
				console.error('[work-done-bell] plugins.bundle.settings registration failed', error);
			}
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	},
});
