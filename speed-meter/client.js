window.__ModuleLoader__.load({
  id: '@local/speed-meter',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const NS = 'speed-meter';
    const POLL_MS = 250;

    const fmtTokS = (v) => {
      if (v === null || v === undefined || !Number.isFinite(v)) return '—';
      if (v >= 1000) return (Math.round(v / 100) / 10).toString().replace(/\.0$/, '') + 'k';
      return (Math.round(v * 10) / 10).toString();
    };

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, {
          zh: { decode: '解码速度', prefill: '预填速度' },
          en: { decode: 'Decode speed', prefill: 'Prefill speed' },
        }));
        const t = ctx.locale.bind(NS);

        function SpeedBar(props) {
          const sessionId = props?.sessionId ? String(props.sessionId) : null;
          const [snap, setSnap] = React.useState(null);

          React.useEffect(() => {
            if (!sessionId) return undefined;
            let alive = true;
            const poll = async () => {
              try {
                const res = await fetch('/api/speed-meter?session=' + encodeURIComponent(sessionId), { cache: 'no-store' });
                if (!res.ok) return;
                const data = await res.json();
                if (alive) setSnap(data);
              } catch { /* Host route not ready yet; next poll retries. */ }
            };
            poll();
            const id = setInterval(poll, POLL_MS);
            return () => { alive = false; clearInterval(id); };
          }, [sessionId]);

          // Only two numbers are shown. During a live call the decode speed
          // is the sliding-window estimate; the prefill estimate is only known
          // once the call finishes (usage chunk), so it shows — until then.
          let decode = null;
          let prefill = null;
          if (snap?.current) {
            if (snap.current.phase === 'decoding') decode = snap.current.instantTokS;
          } else if (snap?.last) {
            decode = snap.last.avgDecode;
            prefill = snap.last.prefillEst;
          }

          const bar = {
            display: 'flex', alignItems: 'center', gap: 16,
            padding: '5px 10px', margin: '4px 0 2px', fontSize: 12, lineHeight: 1.5,
            borderRadius: 8, border: '1px solid var(--dsw-alias-border-l1)',
            background: 'var(--dsw-alias-bg-layer-1)',
            color: 'var(--dsw-alias-label-secondary)', userSelect: 'text',
          };
          const value = {
            color: 'var(--dsw-alias-label-primary)', fontWeight: 700, fontSize: 14,
          };
          return h('div', { style: bar },
            h('span', null, `${t('decode')} `,
              h('span', { style: value }, `${fmtTokS(decode)} tok/s`)),
            h('span', null, `${t('prefill')} `,
              h('span', { style: value }, `${fmtTokS(prefill)} tok/s`)),
          );
        }

        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id: 'speed-meter', order: 5,
        }, SpeedBar));
      },
    };
  },
});
