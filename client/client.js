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
		const SOUND_URL = '/dsh-work-done-bell/sound';
		const WINDOWS_NOTIFICATION_URL = '/dsh-work-done-bell/windows-notification';
		const MUTE_WHEN_FOREGROUND_URL = '/dsh-work-done-bell/mute-when-foreground';
		const PREVIEW_URL = '/dsh-work-done-bell/preview';
		const POLL_MS = 1000;
		const TOAST_MS = 9000;
		const MAX_TOASTS = 4;

		/** Stable per-tab id so a reload replaces the old page's presence entry. */
		function readClientId() {
			const fresh = 'wdb-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
			try {
				if (typeof window === 'undefined' || window === null || window.sessionStorage === undefined) return fresh;
				const key = 'dsh-work-done-bell-client-id';
				const existing = window.sessionStorage.getItem(key);
				if (typeof existing === 'string' && existing.length > 0 && existing.length <= 128) return existing;
				window.sessionStorage.setItem(key, fresh);
				return fresh;
			} catch {
				return fresh;
			}
		}

		const CLIENT_ID = readClientId();

		const CSS = [
			'.dsh-wdb-stack{position:fixed;right:16px;bottom:16px;z-index:60;',
			'display:flex;flex-direction:column;align-items:flex-end;gap:8px;pointer-events:none;',
			'font:400 13px/1.4 system-ui,-apple-system,"Segoe UI",sans-serif}',
			'.dsh-wdb-toast{pointer-events:auto;min-width:200px;max-width:320px;padding:10px 12px;',
			'border-radius:10px;border:1px solid var(--dsw-alias-border-l1);',
			'background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);',
			'box-shadow:0 6px 24px rgba(0,0,0,.18);animation:dsh-wdb-in .18s ease-out;',
			'font:inherit;text-align:left;cursor:pointer}',
			'.dsh-wdb-toast:hover{border-color:var(--dsw-alias-brand-primary)}',
			'.dsh-wdb-toast:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}',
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
			'.dsh-wdb-sound-row{display:flex;align-items:center;gap:8px;margin-top:10px}',
			'.dsh-wdb-sound-path{flex:1;min-width:0;height:30px;padding:0 10px;border-radius:8px;',
			'border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);',
			'color:var(--dsw-alias-label-primary);font:inherit;font-size:12px}',
			'.dsh-wdb-sound-path:focus{outline:none;border-color:var(--dsw-alias-brand-primary)}',
			'.dsh-wdb-sound-path:disabled{opacity:.5}',
			'.dsh-wdb-sound-path::placeholder{color:var(--dsw-alias-label-secondary)}',
			'.dsh-wdb-settings-subhead{display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-top:16px}',
			'.dsh-wdb-sound-hint{margin-bottom:8px}',
			'.dsh-wdb-preview{white-space:nowrap;flex:none}',
			'.dsh-wdb-toggle{display:inline-flex;align-items:center;gap:6px;font-size:12px;',
			'color:var(--dsw-alias-label-secondary);cursor:pointer;white-space:nowrap;flex:none}',
			'.dsh-wdb-toggle input{accent-color:var(--dsw-alias-brand-primary);cursor:pointer;margin:0}',
			'.dsh-wdb-toggle[data-disabled="true"]{opacity:.6;cursor:default}',
			'.dsh-wdb-toggle[data-disabled="true"] input{cursor:default}',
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

		/** Set by `apply`; opens the finished session through the Workspace UI. */
		let openSessionHandler = null;

		/**
		 * Ask the Workspace UI to reveal a session. Returns whether a handler was
		 * available, so a click without one is simply a no-op.
		 * @param {unknown} sessionId
		 * @returns {boolean}
		 */
		function requestOpenSession(sessionId) {
			if (openSessionHandler === null || typeof sessionId !== 'string' || sessionId === '') return false;
			try {
				openSessionHandler(sessionId);
				return true;
			} catch (error) {
				console.error('[work-done-bell] openSession failed', error);
				return false;
			}
		}

		/** @returns {boolean} whether this browser/desktop client runs on Windows. */
		function isWindowsClient() {
			try {
				const nav = typeof window !== 'undefined' && window !== null ? window.navigator : undefined;
				if (nav === undefined || nav === null) return false;
				const platform = typeof nav.platform === 'string' ? nav.platform : '';
				const userAgent = typeof nav.userAgent === 'string' ? nav.userAgent : '';
				return /^Win/i.test(platform) || /Windows/i.test(userAgent);
			} catch {
				return false;
			}
		}

		/**
		 * Whether this DSH page is the active, visible window: focused by the user
		 * and not hidden/minimized. Presence is reported with every state poll and
		 * immediately on focus/blur/visibility changes.
		 * @returns {boolean}
		 */
		function isForeground() {
			try {
				if (typeof document === 'undefined' || document === null) return false;
				if (document.visibilityState === 'hidden' || document.hidden === true) return false;
				if (typeof document.hasFocus === 'function') return document.hasFocus();
				return document.visibilityState === 'visible';
			} catch {
				return false;
			}
		}

		/** @returns {boolean} whether the Web Notification API is present. */
		function notificationAvailable() {
			return typeof Notification !== 'undefined' && typeof Notification === 'function';
		}

		/**
		 * Ask for the notification permission when a Windows client can show a
		 * native notification. Never throws; resolves to the resulting permission.
		 * @returns {Promise<string>}
		 */
		function requestNativePermission() {
			if (!notificationAvailable() || typeof Notification.requestPermission !== 'function') {
				return Promise.resolve('denied');
			}
			try {
				const pending = Notification.requestPermission();
				if (pending !== undefined && pending !== null && typeof pending.then === 'function') {
					return pending.then(
						(permission) => permission,
						() => 'denied',
					);
				}
				return Promise.resolve(Notification.permission);
			} catch {
				return Promise.resolve('denied');
			}
		}

		/** @param {'ok' | 'error'} kind @returns {string} */
		function toastTitle(kind) {
			return kind === 'error' ? '这一轮以错误结束' : '工作完成';
		}

		/** The bottom-right stack: completion toasts plus the persistent switch. */
		function WorkDoneBell() {
			const [enabled, setEnabled] = React.useState(true);
			const [toasts, setToasts] = React.useState([]);
			const revRef = React.useRef(0);
			const nativeRefs = React.useRef([]);

			// Ask once on mount so a completion can show a native Windows toast
			// without waiting for a permission prompt.
			React.useEffect(() => {
				if (isWindowsClient() && notificationAvailable() && Notification.permission === 'default') {
					requestNativePermission();
				}
			}, []);

			React.useEffect(() => {
				let stopped = false;
				const pushFallback = (fresh) => {
					if (stopped) return;
					setToasts((prev) => prev.concat(fresh).slice(-MAX_TOASTS));
				};
				const showNative = (fresh) => {
					if (stopped) return;
					for (const event of fresh) {
						try {
							const notification = new Notification(toastTitle(event.kind), {
								body: toastContext(event),
								silent: true,
								tag: 'dsh-work-done-bell-' + event.rev,
							});
							nativeRefs.current.push(notification);
							const cleanup = () => {
								nativeRefs.current = nativeRefs.current.filter((item) => item !== notification);
							};
							notification.onclick = () => {
								try {
									if (typeof window !== 'undefined' && typeof window.focus === 'function') window.focus();
								} catch {}
								requestOpenSession(event.sessionId);
								try {
									notification.close();
								} catch {}
								cleanup();
							};
							notification.onclose = cleanup;
							notification.onerror = cleanup;
						} catch (error) {
							pushFallback([event]);
						}
					}
				};
				const deliver = (fresh, allowNative) => {
					if (fresh.length === 0) return;
					const native = allowNative && isWindowsClient() && notificationAvailable();
					if (!native) {
						pushFallback(fresh);
						return;
					}
					if (Notification.permission === 'granted') {
						showNative(fresh);
						return;
					}
					if (Notification.permission === 'default' && typeof Notification.requestPermission === 'function') {
						requestNativePermission().then((permission) => {
							if (permission === 'granted') showNative(fresh);
							else pushFallback(fresh);
						});
						return;
					}
					pushFallback(fresh);
				};
				// Timestamp-based so a reloaded page's reports still sort after the
				// previous page's reports for the same CLIENT_ID.
				let tickSeq = Date.now() * 1000;
				const tick = () => {
					const seq = ++tickSeq;
					const foreground = isForeground() ? '1' : '0';
					fetch(
						STATE_URL +
							'?since=' +
							revRef.current +
							'&client=' +
							encodeURIComponent(CLIENT_ID) +
							'&foreground=' +
							foreground +
							'&seq=' +
							seq,
						{ headers: { accept: 'application/json' } },
					)
						.then((res) => (res.ok ? res.json() : null))
						.then((data) => {
							if (stopped || data === null || data === undefined) return;
							if (typeof data.rev === 'number') revRef.current = data.rev;
							const enabledNow = data.enabled !== false;
							setEnabled(enabledNow);
							if (enabledNow && Array.isArray(data.events) && data.events.length > 0) {
								const fresh = data.events.map((event) => ({
									rev: event.rev,
									sessionId: String(event.sessionId),
									kind: event.kind === 'error' ? 'error' : 'ok',
									workspaceTitle: typeof event.workspaceTitle === 'string' ? event.workspaceTitle : '',
									sessionTitle: typeof event.sessionTitle === 'string' ? event.sessionTitle : '',
								}));
								deliver(fresh, data.windowsNotification !== false);
							}
						})
						.catch(() => {});
				};
				const refreshPresence = () => {
					if (!stopped) tick();
				};
				const targetWindow = typeof window !== 'undefined' && window !== null ? window : undefined;
				const targetDocument = typeof document !== 'undefined' && document !== null ? document : undefined;
				const windowEvents = ['focus', 'blur', 'pageshow'];
				if (targetWindow !== undefined && typeof targetWindow.addEventListener === 'function') {
					for (const name of windowEvents) targetWindow.addEventListener(name, refreshPresence);
				}
				if (targetDocument !== undefined && typeof targetDocument.addEventListener === 'function') {
					targetDocument.addEventListener('visibilitychange', refreshPresence);
				}
				tick();
				const timer = setInterval(tick, POLL_MS);
				return () => {
					stopped = true;
					clearInterval(timer);
					if (targetWindow !== undefined && typeof targetWindow.removeEventListener === 'function') {
						for (const name of windowEvents) targetWindow.removeEventListener(name, refreshPresence);
					}
					if (targetDocument !== undefined && typeof targetDocument.removeEventListener === 'function') {
						targetDocument.removeEventListener('visibilitychange', refreshPresence);
					}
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
					'button',
					{
						key: 'toast-' + toast.rev,
						type: 'button',
						className: 'dsh-wdb-toast',
						'data-kind': toast.kind,
						title: '点击打开对应会话',
						onClick: () => {
							requestOpenSession(toast.sessionId);
							setToasts((prev) => prev.filter((item) => item.rev !== toast.rev));
						},
					},
					React.createElement(
						'div',
						{ className: 'dsh-wdb-title' },
						toastTitle(toast.kind),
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

		/** Read a JSON response body, tolerating a non-JSON error page. */
		function readJson(res) {
			return res.json().catch(() => null);
		}

		/**
		 * Settings-page control for the completion cue: the sound source (system
		 * bark by default, or a custom local audio file) and the custom-file
		 * volume.
		 */
		function VolumeControl() {
			const [volume, setVolume] = React.useState(100);
			const [soundPath, setSoundPath] = React.useState('');
			const [ready, setReady] = React.useState(false);
			const [status, setStatus] = React.useState('');
			const [message, setMessage] = React.useState('');
			const [previewing, setPreviewing] = React.useState(false);
			const [savingPath, setSavingPath] = React.useState(false);
			const [windowsOn, setWindowsOn] = React.useState(true);
			const [windowsBusy, setWindowsBusy] = React.useState(false);
			const [muteForegroundOn, setMuteForegroundOn] = React.useState(false);
			const [muteForegroundBusy, setMuteForegroundBusy] = React.useState(false);
			const savedRef = React.useRef(100);
			const savedPathRef = React.useRef('');
			const seqRef = React.useRef(0);
			const mountedRef = React.useRef(true);

			React.useEffect(() => {
				mountedRef.current = true;
				fetch(STATE_URL, { headers: { accept: 'application/json' } })
					.then((res) => (res.ok ? readJson(res) : null))
					.then((data) => {
						if (!mountedRef.current) return;
						const current = clampPercent(data && typeof data.volume === 'number' ? data.volume : 100);
						const currentPath =
							data && typeof data.soundPath === 'string' && data.soundPath.trim() !== ''
								? data.soundPath
								: '';
						const currentWindows =
							data && typeof data.windowsNotification === 'boolean' ? data.windowsNotification : true;
						const currentMuteForeground = data && data.muteWhenForeground === true;
						savedRef.current = current;
						savedPathRef.current = currentPath;
						setVolume(current);
						setSoundPath(currentPath);
						setWindowsOn(currentWindows);
						setMuteForegroundOn(currentMuteForeground);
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
				setMessage('');
				const timer = setTimeout(() => {
					fetch(VOLUME_URL, {
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify({ volume }),
					})
						.then((res) => (res.ok ? readJson(res) : null))
						.then((data) => {
							if (!mountedRef.current || seq !== seqRef.current) return;
							if (data !== null && data !== undefined && typeof data.volume === 'number') {
								savedRef.current = data.volume;
								setVolume(data.volume);
								setStatus('saved');
							} else {
								setStatus('error');
								setMessage('');
							}
						})
						.catch(() => {
							if (mountedRef.current && seq === seqRef.current) {
								setStatus('error');
								setMessage('');
							}
						});
				}, 300);
				return () => clearTimeout(timer);
			}, [volume, ready]);

			const saveSoundPath = (nextPath) => {
				if (!ready || savingPath) return;
				const value = typeof nextPath === 'string' ? nextPath.trim() : soundPath.trim();
				if (value === savedPathRef.current) {
					setSoundPath(value);
					return;
				}
				setSavingPath(true);
				setStatus('saving');
				setMessage('');
				fetch(SOUND_URL, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ soundPath: value }),
				})
					.then((res) => readJson(res).then((data) => ({ ok: res.ok, data })))
					.then((result) => {
						if (!mountedRef.current) return;
						if (result.ok && result.data && typeof result.data.soundPath === 'string') {
							savedPathRef.current = result.data.soundPath;
							setSoundPath(result.data.soundPath);
							setStatus('saved');
							setMessage('');
						} else {
							setStatus('error');
							setMessage(
								result.data && typeof result.data.error === 'string' ? result.data.error : '',
							);
						}
					})
					.catch(() => {
						if (mountedRef.current) {
							setStatus('error');
							setMessage('');
						}
					})
					.finally(() => {
						if (mountedRef.current) setSavingPath(false);
					});
			};

			const useSystemSound = () => {
				saveSoundPath('');
			};

			const toggleWindowsNotification = () => {
				if (!ready || windowsBusy) return;
				const next = !windowsOn;
				setWindowsOn(next);
				setWindowsBusy(true);
				setStatus('saving');
				setMessage('');
				fetch(WINDOWS_NOTIFICATION_URL, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ on: next }),
				})
					.then((res) => readJson(res).then((data) => ({ ok: res.ok, data })))
					.then((result) => {
						if (!mountedRef.current) return;
						if (
							result.ok &&
							result.data &&
							typeof result.data.windowsNotification === 'boolean'
						) {
							setWindowsOn(result.data.windowsNotification);
							setStatus('saved');
							setMessage('');
							if (result.data.windowsNotification && isWindowsClient()) requestNativePermission();
						} else {
							setWindowsOn(!next);
							setStatus('error');
							setMessage(
								result.data && typeof result.data.error === 'string' ? result.data.error : '',
							);
						}
					})
					.catch(() => {
						if (mountedRef.current) {
							setWindowsOn(!next);
							setStatus('error');
							setMessage('');
						}
					})
					.finally(() => {
						if (mountedRef.current) setWindowsBusy(false);
					});
			};

			const toggleMuteWhenForeground = () => {
				if (!ready || muteForegroundBusy) return;
				const next = !muteForegroundOn;
				setMuteForegroundOn(next);
				setMuteForegroundBusy(true);
				setStatus('saving');
				setMessage('');
				fetch(MUTE_WHEN_FOREGROUND_URL, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ on: next }),
				})
					.then((res) => readJson(res).then((data) => ({ ok: res.ok, data })))
					.then((result) => {
						if (!mountedRef.current) return;
						if (
							result.ok &&
							result.data &&
							typeof result.data.muteWhenForeground === 'boolean'
						) {
							setMuteForegroundOn(result.data.muteWhenForeground);
							setStatus('saved');
							setMessage('');
						} else {
							setMuteForegroundOn(!next);
							setStatus('error');
							setMessage(
								result.data && typeof result.data.error === 'string' ? result.data.error : '',
							);
						}
					})
					.catch(() => {
						if (mountedRef.current) {
							setMuteForegroundOn(!next);
							setStatus('error');
							setMessage('');
						}
					})
					.finally(() => {
						if (mountedRef.current) setMuteForegroundBusy(false);
					});
			};

			const preview = () => {
				const value = soundPath.trim();
				const custom = value !== '';
				if (!ready || previewing || (custom && volume <= 0)) return;
				setPreviewing(true);
				fetch(PREVIEW_URL, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ volume, soundPath: value }),
				})
					.then((res) => readJson(res).then((data) => ({ ok: res.ok, data })))
					.then((result) => {
						if (!mountedRef.current) return;
						if (!result.ok || !result.data || result.data.ok !== true) {
							setStatus('error');
							setMessage(
								result.data && typeof result.data.error === 'string' ? result.data.error : '',
							);
						}
					})
					.catch(() => {
						if (mountedRef.current) {
							setStatus('error');
							setMessage('');
						}
					})
					.finally(() => {
						if (mountedRef.current) setPreviewing(false);
					});
			};

			const custom = soundPath.trim() !== '';
			const dirty = soundPath.trim() !== savedPathRef.current;
			const windowsClient = isWindowsClient();
			const statusText =
				status === 'saving'
					? '保存中…'
					: status === 'saved'
						? '已保存'
						: status === 'error'
							? message || '操作失败，请重试'
							: '';

			return React.createElement(
				'section',
				{ className: 'dsh-wdb-settings', 'aria-label': '完成提示音设置' },
				React.createElement(
					'div',
					{ className: 'dsh-wdb-settings-head' },
					React.createElement(
						'div',
						null,
						React.createElement('div', { className: 'dsh-wdb-settings-title' }, '完成提示音'),
						React.createElement(
							'div',
							{ className: 'dsh-wdb-settings-desc' },
							'默认播放 Windows 系统提示音（Asterisk）。填入本机 .mp3 / .wav 文件的绝对路径即可换成自定义铃声。',
						),
					),
					React.createElement(
						'span',
						{ className: 'dsh-wdb-settings-value' },
						custom ? '自定义铃声' : '系统默认音效',
					),
				),
				React.createElement(
					'div',
					{ className: 'dsh-wdb-sound-row' },
					React.createElement('input', {
						type: 'text',
						className: 'dsh-wdb-sound-path',
						value: soundPath,
						placeholder: '留空使用系统默认音效，例如 C:\\Music\\done.mp3',
						spellCheck: false,
						disabled: !ready || savingPath,
						'aria-label': '自定义铃声文件路径',
						onChange: (event) => setSoundPath(event.target.value),
						onKeyDown: (event) => {
							if (event.key === 'Enter') {
								event.preventDefault();
								saveSoundPath();
							}
						},
					}),
					React.createElement(
						'button',
						{
							type: 'button',
							className: 'dsh-wdb-preview',
							disabled: !ready || savingPath || !dirty,
							onClick: () => saveSoundPath(),
						},
						savingPath ? '保存中…' : '保存',
					),
					React.createElement(
						'button',
						{
							type: 'button',
							className: 'dsh-wdb-preview',
							disabled: !ready || savingPath || savedPathRef.current === '',
							onClick: useSystemSound,
						},
						'用系统默认',
					),
				),
				React.createElement(
					'div',
					{ className: 'dsh-wdb-settings-subhead' },
					React.createElement(
						'div',
						null,
						React.createElement(
							'div',
							{ className: 'dsh-wdb-settings-title' },
							'DSH 在前台时不播放提示音',
						),
						React.createElement(
							'div',
							{ className: 'dsh-wdb-settings-desc' },
							'开启后，DSH 窗口位于前台且正在使用时，完成任务不再播放提示音；切到后台后仍会播放。默认关闭，保持播放。',
						),
					),
					React.createElement(
						'label',
						{ className: 'dsh-wdb-toggle', 'data-disabled': 'false' },
						React.createElement('input', {
							type: 'checkbox',
							checked: muteForegroundOn,
							disabled: !ready || muteForegroundBusy,
							'aria-label': 'DSH 在前台时不播放提示音',
							onChange: toggleMuteWhenForeground,
						}),
						React.createElement(
							'span',
							null,
							muteForegroundOn ? '前台静音' : '照常播放',
						),
					),
				),
				React.createElement(
					'div',
					{ className: 'dsh-wdb-settings-subhead' },
					React.createElement(
						'div',
						null,
						React.createElement('div', { className: 'dsh-wdb-settings-title' }, 'Windows 系统通知'),
						React.createElement(
							'div',
							{ className: 'dsh-wdb-settings-desc' },
							windowsClient
								? '在 Windows 上完成任务时弹出系统通知；关闭后改用 DSH 内右下角提示。点击通知可打开对应会话。'
								: '仅 Windows 可用；当前系统继续使用 DSH 内右下角提示。',
						),
					),
					React.createElement(
						'label',
						{ className: 'dsh-wdb-toggle', 'data-disabled': windowsClient ? 'false' : 'true' },
						React.createElement('input', {
							type: 'checkbox',
							checked: windowsOn && windowsClient,
							disabled: !ready || windowsBusy || !windowsClient,
							'aria-label': '启用 Windows 系统通知',
							onChange: toggleWindowsNotification,
						}),
						React.createElement(
							'span',
							null,
							windowsClient ? (windowsOn ? '已开启' : '已关闭') : '仅 Windows 可用',
						),
					),
				),
				React.createElement(
					'div',
					{ className: 'dsh-wdb-settings-subhead' },
					React.createElement('div', { className: 'dsh-wdb-settings-title' }, '完成提示音音量'),
					React.createElement('span', { className: 'dsh-wdb-settings-value' }, volume + '%'),
				),
				React.createElement(
					'div',
					{ className: 'dsh-wdb-settings-desc dsh-wdb-sound-hint' },
					custom
						? '仅对自定义铃声生效；系统音效由系统音量控制。'
						: '当前使用系统音效，音量由系统音量控制；换成自定义铃声后可单独调节。',
				),
				React.createElement('input', {
					type: 'range',
					className: 'dsh-wdb-volume',
					min: 0,
					max: 100,
					step: 1,
					value: volume,
					disabled: !ready || !custom,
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
							disabled: !ready || previewing || (custom && volume <= 0),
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

		const inject = ['slots', 'uiWorkspace'];

		/** @param {import('@deepseek-ai/cordis').Context} ctx - the plugin's own context. */
		function apply(ctx) {
			openSessionHandler = null;
			try {
				const uiWorkspace = ctx.uiWorkspace;
				if (uiWorkspace !== undefined && uiWorkspace !== null && typeof uiWorkspace.openSession === 'function') {
					openSessionHandler = (sessionId) => {
						uiWorkspace.openSession(sessionId);
					};
				}
			} catch (error) {
				console.error('[work-done-bell] uiWorkspace lookup failed', error);
			}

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
