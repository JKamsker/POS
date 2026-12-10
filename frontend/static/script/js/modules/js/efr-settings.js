/*
 * Settings > Fiscalization (EFR) - the efsta Fiscal Register.
 *
 * Reads and writes /efr/settings, shows /efr/status (is the EFR reachable,
 * what is waiting, the last receipts, which country rules apply), resends
 * waiting receipts and triggers the events a person starts on purpose
 * (X/Z report, zero receipt, operator logout). The server decides
 * everything; this page only renders it. See docs/EFR_FISCALIZATION.md.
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
    /* The text shown for a map is lossy for names containing , ; = - so a field the
       person did not touch is sent back as the object the server gave us. */
    _mapValue: function (field) {
        var raw = $('#efr_' + field).val();
        var saved = PosnicPro.efrSettings._saved && PosnicPro.efrSettings._saved[field];
        if (saved && typeof saved === 'object' && raw === PosnicPro.efrSettings._mapText(saved)) {
            return saved;
        }
        return raw;
    },
    _countries: function (list, selected) {
        var esc = PosnicPro.efrSettings._esc;
        /* Refresh and the event buttons reload the status only: a country the
           person picked but did not save stays selected. */
        var $country = $('#efr_country');
        if ($country.children().length > 1 && $country.val() !== null) { selected = $country.val(); }
        var html = '<option value="">' + esc(PosnicPro.efrSettings._t('lang_efr_generic', 'Generic')) + '</option>';
        (list || []).forEach(function (c) {
            html += '<option value="' + esc(c.code) + '"' + (c.code === selected ? ' selected' : '') + '>' +
                esc(c.code + ' - ' + c.name) + '</option>';
        });
        $('#efr_country').html(html);
    },
    load: function () {
        PosnicPro.get({ url: 'efr/settings' }, function (response) {
            var s = (response && response.data) || {};
            PosnicPro.efrSettings._saved = s;
            $('#efr_enabled').prop('checked', s.enabled === true);
            $('#efr_country').val(s.country || '');
            $('#efr_url').val(s.url || '');
            $('#efr_tl').val(s.tl || '');
            $('#efr_tt').val(s.tt || '');
            $('#efr_timeout_ms').val(s.timeout_ms || 10000);
            $('#efr_tax_groups').val(PosnicPro.efrSettings._mapText(s.tax_groups));
            $('#efr_payment_groups').val(PosnicPro.efrSettings._mapText(s.payment_groups));
            $('#efr_default_payment_group').val(s.default_payment_group || 'creditcard');
            $('#efr_tax_id').val(s.tax_id || '');
            $('#efr_test').prop('checked', s.test === true);
            $('#efr_operator_tins').val(PosnicPro.efrSettings._mapText(s.operator_tins));
            $('#efr_operator_ssns').val(PosnicPro.efrSettings._mapText(s.operator_ssns));
            $('#efr_non_taxable_group').val(s.non_taxable_group || 'E');
        });
        PosnicPro.efrSettings.loadStatus();
    },
    save: function () {
        var body = {
            enabled: $('#efr_enabled').is(':checked'),
            country: $('#efr_country').val(),
            url: $('#efr_url').val(),
            tl: $('#efr_tl').val(),
            tt: $('#efr_tt').val(),
            timeout_ms: Number($('#efr_timeout_ms').val()) || 10000,
            tax_groups: PosnicPro.efrSettings._mapValue('tax_groups'),
            payment_groups: PosnicPro.efrSettings._mapValue('payment_groups'),
            default_payment_group: $('#efr_default_payment_group').val(),
            tax_id: $('#efr_tax_id').val(),
            test: $('#efr_test').is(':checked'),
            operator_tins: PosnicPro.efrSettings._mapValue('operator_tins'),
            operator_ssns: PosnicPro.efrSettings._mapValue('operator_ssns'),
            non_taxable_group: $('#efr_non_taxable_group').val() || 'E'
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
            PosnicPro.efrSettings._countries(s.countries, s.country || '');
            var p = s.profile || {};
            var rules = [];
            if (p.start_transaction) rules.push(t('lang_efr_rule_tse', 'TSE start at the first article'));
            if (p.fiscal_printer) rules.push(t('lang_efr_rule_printer', 'the EFR prints the fiscal receipt on the fiscal printer'));
            if (p.operator_tin) rules.push(t('lang_efr_rule_tin', 'operator tax number required'));
            if (p.operator_login) rules.push(t('lang_efr_rule_login', 'operators are logged in automatically'));
            if (p.opening_balance) rules.push(t('lang_efr_rule_opening', 'open the day with the opening balance (open the cash register)'));
            if (p.reprint) rules.push(t('lang_efr_rule_reprint', 'reprints are registered'));
            $('#efr_country_hint').text(s.country ? (p.name + (rules.length ? ': ' + rules.join(', ') : '')) : t('lang_efr_country_hint', 'Decides which country rules are added to every transaction.'));
            $('#efr_logout_button').toggle(p.operator_login === true);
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
                return '<tr><td>' + esc(r.sale_number || r.sale_id || '') + '</td><td>' + esc(r.kind) + '</td><td>' + esc(r.state) +
                    (r.attempts > 1 ? ' (' + esc(r.attempts) + ')' : '') + '</td><td>' + esc(r.fn) + '</td><td>' +
                    esc([r.error_code, r.message].filter(Boolean).join(' ')) + '</td></tr>';
            }).join('');
            $('#efr_recent').html(rows || '<tr><td colspan="5" class="text-center text-muted">' + esc(t('lang_efr_none_yet', 'Nothing sent yet.')) + '</td></tr>');
        });
    },
    retry: function () {
        var t = PosnicPro.efrSettings._t;
        PosnicPro.post({ url: 'efr/retry', data: JSON.stringify({}) }, function (response) {
            var d = (response && response.data) || {};
            var text = response.message;
            if (d.sent != null || d.rejected != null || d.pending != null) {
                text = (d.sent || 0) + ' ' + t('lang_efr_retry_sent', 'sent') + ', ' +
                    (d.rejected || 0) + ' ' + t('lang_efr_retry_rejected', 'refused') + ', ' +
                    (d.pending || 0) + ' ' + t('lang_efr_retry_pending', 'still waiting');
            }
            PosnicPro.alert(response.type, text);
            PosnicPro.efrSettings.loadStatus();
        }, function () {
            PosnicPro.alert('error', PosnicPro.efrSettings._t('lang_efr_retry_failed', 'Could not resend to the EFR.'));
        });
    },
    /* X/Z report, zero receipt, logout. A Z report closes the fiscal day, so it asks first. */
    event: function (type) {
        var t = PosnicPro.efrSettings._t;
        var send = function () {
            PosnicPro.post({ url: 'efr/event', data: JSON.stringify({ type: type }) }, function (response) {
                PosnicPro.alert(response.type, response.message);
                PosnicPro.efrSettings.loadStatus();
            }, function (xhr) {
                var resp = {};
                try { resp = JSON.parse(xhr.responseText); } catch (e) { /* plain text */ }
                PosnicPro.alert('error', resp.message || t('lang_efr_event_failed', 'Could not register the event with the EFR.'));
            });
        };
        if (type !== 'z') { send(); return; }
        swal({
            title: t('lang_efr_z_report', 'Z report (close the day)'),
            text: t('lang_efr_z_confirm', 'This closes the fiscal day on the EFR. Continue?'),
            icon: 'warning',
            buttons: true
        }).then(function (yes) { if (yes) send(); });
    }
};

/* A branch switch must not leave the previous branch's values in the form, or a
   later save would write them to the new branch: reload for the new branch. */
$(document).on('posnic:branch-changed', function () {
    if ($('#efr_settings_form').length) { PosnicPro.efrSettings.load(); }
});

/*
 * A receipt printed again after the sale: registered as a duplicate where
 * the country asks for it (FR, SE - the server decides). The first print
 * straight after saving is not a reprint; sales.js marks it.
 */
PosnicPro.efrSettings.afterPrint = function (saleId, data) {
    var efr = data && data.efr;
    if (PosnicPro.efrSettings._firstPrint === String(saleId)) {
        PosnicPro.efrSettings._firstPrint = null;
        return;
    }
    if (!efr || efr.status !== 'registered') return;
    /* A double click on Print must not register the same duplicate twice. */
    var now = Date.now();
    var last = PosnicPro.efrSettings._lastReprint;
    if (last && last.id === String(saleId) && now - last.at < 5000) return;
    PosnicPro.efrSettings._lastReprint = { id: String(saleId), at: now };
    PosnicPro.post({ url: 'efr/reprint/' + encodeURIComponent(saleId), data: JSON.stringify({}) }, function () {}, function () {});
};

/* The EFR printed the fiscal receipt on the fiscal printer (IT, PL, SK, LT, HU):
   a second receipt from Posnic would be one the law does not know. A rejected
   sale printed nothing fiscal, so the cashier still gets a (non-fiscal) receipt. */
PosnicPro.efrSettings.printedFiscally = function (efr) {
    return !!efr && efr.fiscal_printer === true && efr.status !== 'rejected';
};

/* The first print after saving is not a reprint: remember the sale so afterPrint
   skips it once. Set whenever the sale is saved, whether or not it auto-prints. */
PosnicPro.efrSettings.markFirstPrint = function (saleId) {
    if (saleId) { PosnicPro.efrSettings._firstPrint = String(saleId); }
};
