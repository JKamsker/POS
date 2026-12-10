/*
 * Settings > Fiscalization (EFR) - the efsta Fiscal Register.
 *
 * Reads and writes /efr/settings, shows /efr/status (is the EFR reachable,
 * what is waiting, the last receipts) and lets a manager resend waiting
 * receipts. The server decides everything; this page only renders it.
 * See docs/EFR_FISCALIZATION.md.
 */
PosnicPro.efrSettings = {
    _esc: function (s) {
        return String(s == null ? '' : s).replace(/[&<>"]/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
        });
    },
    _t: function (key, fallback) {
        return PosnicPro.i18n && PosnicPro.i18n.t ? PosnicPro.i18n.t(key, fallback) : fallback;
    },
    _mapText: function (map) {
        return Object.keys(map || {}).map(function (key) { return key + '=' + map[key]; }).join(', ');
    },
    load: function () {
        PosnicPro.get({ url: 'efr/settings' }, function (response) {
            var s = (response && response.data) || {};
            $('#efr_enabled').prop('checked', s.enabled === true);
            $('#efr_url').val(s.url || '');
            $('#efr_tl').val(s.tl || '');
            $('#efr_tt').val(s.tt || '');
            $('#efr_timeout_ms').val(s.timeout_ms || 10000);
            $('#efr_tax_groups').val(PosnicPro.efrSettings._mapText(s.tax_groups));
            $('#efr_payment_groups').val(PosnicPro.efrSettings._mapText(s.payment_groups));
            $('#efr_default_payment_group').val(s.default_payment_group || 'creditcard');
            $('#efr_tax_id').val(s.tax_id || '');
            $('#efr_test').prop('checked', s.test === true);
        });
        PosnicPro.efrSettings.loadStatus();
    },
    save: function () {
        var body = {
            enabled: $('#efr_enabled').is(':checked'),
            url: $('#efr_url').val(),
            tl: $('#efr_tl').val(),
            tt: $('#efr_tt').val(),
            timeout_ms: Number($('#efr_timeout_ms').val()) || 10000,
            tax_groups: $('#efr_tax_groups').val(),
            payment_groups: $('#efr_payment_groups').val(),
            default_payment_group: $('#efr_default_payment_group').val(),
            tax_id: $('#efr_tax_id').val(),
            test: $('#efr_test').is(':checked')
        };
        PosnicPro.put({ url: 'efr/settings', data: JSON.stringify(body) }, function (response) {
            PosnicPro.alert(response.type, response.message);
            if (response.type === 'success') { PosnicPro.efrSettings.load(); }
        }, function (xhr) {
            var resp = {};
            try { resp = JSON.parse(xhr.responseText); } catch (e) { /* plain text */ }
            PosnicPro.alert('error', resp.message || PosnicPro.efrSettings._t('lang_efr_save_failed', 'Could not save the EFR settings.'));
        });
    },
    loadStatus: function () {
        var esc = PosnicPro.efrSettings._esc;
        var t = PosnicPro.efrSettings._t;
        PosnicPro.get({ url: 'efr/status' }, function (response) {
            var s = (response && response.data) || {};
            var line;
            if (!s.enabled) {
                line = t('lang_efr_off', 'Off - sales are not sent to an EFR.');
            } else if (s.efr && s.efr.reachable) {
                line = t('lang_efr_reachable', 'EFR reachable') + ' (' + s.url + ')';
            } else {
                line = t('lang_efr_unreachable', 'EFR not reachable') + ' (' + s.url + ')';
            }
            if (s.pending) {
                line += ' - ' + s.pending + ' ' + t('lang_efr_waiting', 'receipt(s) waiting');
            }
            $('#efr_status_text').text(line);
            var rows = (s.recent || []).map(function (r) {
                return '<tr><td>' + esc(r.sale_number || r.sale_id) + '</td><td>' + esc(r.kind) + '</td><td>' + esc(r.state) +
                    (r.attempts > 1 ? ' (' + esc(r.attempts) + ')' : '') + '</td><td>' + esc(r.fn) + '</td><td>' +
                    esc([r.error_code, r.message].filter(Boolean).join(' ')) + '</td></tr>';
            }).join('');
            $('#efr_recent').html(rows || '<tr><td colspan="5" class="text-center text-muted">' + esc(t('lang_efr_none_yet', 'Nothing sent yet.')) + '</td></tr>');
        });
    },
    retry: function () {
        PosnicPro.post({ url: 'efr/retry', data: JSON.stringify({}) }, function (response) {
            PosnicPro.alert(response.type, response.message);
            PosnicPro.efrSettings.loadStatus();
        }, function () {
            PosnicPro.alert('error', PosnicPro.efrSettings._t('lang_efr_retry_failed', 'Could not resend to the EFR.'));
        });
    }
};
