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
        var t = PosnicPro.efrSettings._t;
        /* Refresh and the event buttons reload the status only: a country the
           person picked but did not save stays selected. */
        var $country = $('#efr_country');
        if ($country.children().length > 1 && $country.val() !== null) { selected = $country.val(); }
        var html = '<option value="">' + esc(PosnicPro.efrSettings._t('lang_efr_generic', 'Generic')) + '</option>' +
            '<option value="AUTO"' + (selected === 'AUTO' ? ' selected' : '') + '>' +
            esc(t('lang_efr_country_auto', 'Auto: the country the EFR reports')) + '</option>';
        (list || []).forEach(function (c) {
            html += '<option value="' + esc(c.code) + '"' + (c.code === selected ? ' selected' : '') + '>' +
                esc(c.code + ' - ' + c.name) + '</option>';
        });
        $('#efr_country').html(html);
        /* The country list arrives on its own: the saved country can only be
           selected once its option exists, and the form is not saved before. */
        PosnicPro.efrSettings._haveCountries = true;
        PosnicPro.efrSettings._ready();
    },
    _haveSettings: false,
    _haveCountries: false,
    _ready: function () {
        var self = PosnicPro.efrSettings;
        if (!self._haveSettings || !self._haveCountries || self._loaded) return;
        var saved = self._saved || {};
        $('#efr_country').val((saved.country_choice != null ? saved.country_choice : saved.country) || '');
        self._loaded = true;
    },
    /* Each load belongs to the branch selected when it started. A response
       that arrives after a newer load (another branch) is dropped, and the
       form cannot be saved until the current branch's settings are in it. */
    _generation: 0,
    _loaded: false,
    load: function () {
        var generation = ++PosnicPro.efrSettings._generation;
        PosnicPro.efrSettings._loaded = false;
        PosnicPro.efrSettings._haveSettings = false;
        PosnicPro.efrSettings._haveCountries = false;
        PosnicPro.efrSettings._saved = null;
        PosnicPro.get({ url: 'efr/settings' }, function (response) {
            if (generation !== PosnicPro.efrSettings._generation) return;
            if (!response || response.type !== 'success') return;
            var s = response.data || {};
            PosnicPro.efrSettings._saved = s;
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
            $('#efr_operator_tins').val(PosnicPro.efrSettings._mapText(s.operator_tins));
            $('#efr_operator_ssns').val(PosnicPro.efrSettings._mapText(s.operator_ssns));
            $('#efr_non_taxable_group').val(s.non_taxable_group || 'E');
            $('#efr_claim_unstamped').prop('checked', s.claim_unstamped !== false);
            $('#efr_training_operators').val((s.training_operators || []).join(', '));
            $('#efr_send_config').prop('checked', s.send_config === true);
            $('#efr_company_number').val(s.company_number || '');
            PosnicPro.efrSettings._haveSettings = true;
            PosnicPro.efrSettings._ready();
        });
        PosnicPro.efrSettings.loadStatus();
    },
    save: function () {
        var t = PosnicPro.efrSettings._t;
        if (!PosnicPro.efrSettings._loaded) {
            PosnicPro.alert('error', t('lang_efr_not_loaded', 'The settings of this branch are still loading. Try again in a moment.'));
            return;
        }
        var generation = PosnicPro.efrSettings._generation;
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
            non_taxable_group: $('#efr_non_taxable_group').val() || 'E',
            claim_unstamped: $('#efr_claim_unstamped').is(':checked'),
            training_operators: $('#efr_training_operators').val(),
            send_config: $('#efr_send_config').is(':checked'),
            company_number: $('#efr_company_number').val()
        };
        PosnicPro.put({ url: 'efr/settings', data: JSON.stringify(body) }, function (response) {
            PosnicPro.alert(response.type, response.message);
            if (response.type === 'success' && generation === PosnicPro.efrSettings._generation) { PosnicPro.efrSettings.load(); }
        }, function (xhr) {
            var resp = {};
            try { resp = JSON.parse(xhr.responseText); } catch (e) { /* plain text */ }
            PosnicPro.alert('error', resp.message || PosnicPro.efrSettings._t('lang_efr_save_failed', 'Could not save the EFR settings.'));
        });
    },
    loadStatus: function () {
        var esc = PosnicPro.efrSettings._esc;
        var t = PosnicPro.efrSettings._t;
        var generation = PosnicPro.efrSettings._generation;
        PosnicPro.get({ url: 'efr/status' }, function (response) {
            if (generation !== PosnicPro.efrSettings._generation) return;
            var s = (response && response.data) || {};
            PosnicPro.efrSettings._countries(s.countries, s.country_choice != null ? s.country_choice : (s.country || ''));
            var p = s.profile || {};
            var rules = [];
            if (p.start_transaction) rules.push(t('lang_efr_rule_tse', 'TSE start at the first article'));
            if (p.fiscal_printer) rules.push(t('lang_efr_rule_printer', 'the EFR prints the fiscal receipt on the fiscal printer'));
            if (p.operator_tin) rules.push(t('lang_efr_rule_tin', 'operator tax number required'));
            if (p.operator_login) rules.push(t('lang_efr_rule_login', 'operators are logged in automatically'));
            if (p.opening_balance) rules.push(t('lang_efr_rule_opening', 'open the day with the opening balance (open the cash register)'));
            if (p.reprint) rules.push(t('lang_efr_rule_reprint', 'reprints are registered'));
            var hint = s.country ? (p.name + (rules.length ? ': ' + rules.join(', ') : '')) : t('lang_efr_country_hint', 'Decides which country rules are added to every transaction.');
            if (s.country_choice === 'AUTO') {
                hint = (s.efr_country ? t('lang_efr_country_reported', 'The EFR reports') + ' ' + s.efr_country + '. ' : t('lang_efr_country_unknown', 'The EFR has not reported its country yet; generic rules apply until it does.') + ' ') + (s.country ? hint : '');
            }
            if (s.country_mismatch) {
                hint = t('lang_efr_country_mismatch', 'This EFR is built for') + ' ' + s.efr_country + '. ' + hint;
            }
            $('#efr_country_hint').text(hint).toggleClass('text-danger', s.country_mismatch === true).toggleClass('text-muted', s.country_mismatch !== true);
            var cfg = s.config;
            var cfgLine = '';
            if (cfg) {
                cfgLine = cfg.ok ? t('lang_efr_config_ok', 'Receipt header sent to the EFR.') : t('lang_efr_config_failed', 'The EFR did not take the receipt header:') + ' ' + (cfg.errors || []).join('; ');
                if (cfg.devices && cfg.devices.length) {
                    cfgLine += ' ' + t('lang_efr_config_devices', 'Input devices:') + ' ' + cfg.devices.length;
                }
            }
            $('#efr_config_status').text(cfgLine).toggle(Boolean(cfgLine)).toggleClass('text-danger', Boolean(cfg && !cfg.ok)).toggleClass('text-muted', Boolean(cfg && cfg.ok));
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
        /* SweetAlert2 6 (the one this app loads): type and showCancelButton.
           Confirm resolves, Cancel / Esc / a click outside rejects - so a
           cashier can always back out of closing the fiscal day. */
        swal({
            title: t('lang_efr_z_report', 'Z report (close the day)'),
            text: t('lang_efr_z_confirm', 'This closes the fiscal day on the EFR. Continue?'),
            type: 'warning',
            showCancelButton: true,
            confirmButtonText: t('lang_efr_z_confirm_button', 'Close the day'),
            cancelButtonText: t('lang_efr_cancel', 'Cancel')
        }).then(function () { send(); }, function () { /* kept the day open */ });
    }
};

/* A branch switch must not leave the previous branch's values in the form, or a
   later save would write them to the new branch: reload for the new branch. */
$(document).on('posnic:branch-changed', function () {
    if ($('#efr_settings_form').length) { PosnicPro.efrSettings.load(); }
});

/*
 * A receipt of a sale was printed (called only once a print was accepted).
 * Where the country registers duplicates (FR, SE) the server decides whether
 * this is the registration's original receipt (its first print) or a
 * duplicate; elsewhere it does nothing.
 *
 * Every request carries an id of its own and is kept (in this browser, with
 * the branch it belongs to) until the server has accepted it: one that failed
 * or ran out of time is sent again with the same id, so the server registers
 * it once, however often it is resent. It is never dropped unanswered.
 */
PosnicPro.efrSettings.afterPrint = function (saleId, data, branch) {
    var efr = data && data.efr;
    // No fiscal registration (EFR off) or a refused one: nothing was registered to print.
    if (!efr || typeof efr !== 'object' || efr.status === 'rejected') return;
    var request = {
        saleId: String(saleId),
        // The registration whose receipt this was: the server counts the print against it.
        journalId: efr.journal_id ? String(efr.journal_id) : '',
        requestId: PosnicPro.efrSettings._requestId(),
        // The branch the sale was printed in (taken before the print began), not the one active now.
        branch: String(branch || PosnicPro.local.get('branch_id_set') || ''),
        at: Date.now()
    };
    PosnicPro.efrSettings._pending(function (list) { list.push(request); });
    // The server files a request under the branch it is sent from: another branch's waits for it.
    if (request.branch === String(PosnicPro.local.get('branch_id_set') || '')) {
        PosnicPro.efrSettings._sendReprint(request, true);
    }
};

/*
 * What a print call answered: { success, printed, dialog }. A print counts
 * once a printer took it (also when only some of several did). A browser
 * print dialog does not say whether the person printed or cancelled, so
 * where prints are registered (FR, SE: efr.registers_prints) the cashier is
 * asked first; a cancelled print is no receipt and no duplicate.
 */
PosnicPro.efrSettings.afterPrintResult = function (saleId, data, result, branch) {
    if (!result || !(result.success === true || result.printed > 0)) return;
    var efr = data && data.efr;
    if (!result.dialog || !efr || efr.registers_prints !== true) {
        PosnicPro.efrSettings.afterPrint(saleId, data, branch);
        return;
    }
    var t = PosnicPro.efrSettings._t;
    /* SweetAlert2 6: Confirm resolves, Cancel / Esc / a click outside rejects. */
    swal({
        title: t('lang_efr_print_confirm_title', 'Was the receipt printed?'),
        text: t('lang_efr_print_confirm', 'The fiscal register records every printed receipt. Confirm only if it came out of the printer.'),
        type: 'question',
        showCancelButton: true,
        confirmButtonText: t('lang_efr_print_confirm_yes', 'Yes, it printed'),
        cancelButtonText: t('lang_efr_print_confirm_no', 'No')
    }).then(function () {
        PosnicPro.efrSettings.afterPrint(saleId, data, branch);
    }, function () { /* not printed: nothing to register */ });
};

PosnicPro.efrSettings._requestId = function () {
    var random = window.crypto && window.crypto.getRandomValues
        ? Array.prototype.map.call(window.crypto.getRandomValues(new Uint8Array(12)), function (b) { return ('0' + b.toString(16)).slice(-2); }).join('')
        : Math.random().toString(16).slice(2) + Date.now().toString(16);
    return 'rp-' + random;
};

/* The requests not yet accepted by the server, kept across page loads. */
PosnicPro.efrSettings._pending = function (change) {
    var list = [];
    try { list = JSON.parse(window.localStorage.getItem('posnic_efr_reprints') || '[]') || []; } catch (e) { list = []; }
    if (!Array.isArray(list)) list = [];
    if (change) {
        change(list);
        try { window.localStorage.setItem('posnic_efr_reprints', JSON.stringify(list)); } catch (e) { /* private mode */ }
    }
    return list;
};

PosnicPro.efrSettings._sendReprint = function (request, tell) {
    var t = PosnicPro.efrSettings._t;
    var forget = function () {
        PosnicPro.efrSettings._pending(function (list) {
            for (var i = list.length - 1; i >= 0; i--) { if (list[i].requestId === request.requestId) list.splice(i, 1); }
        });
    };
    PosnicPro.post({
        url: 'efr/reprint/' + encodeURIComponent(request.saleId),
        data: JSON.stringify({ request_id: request.requestId, journal_id: request.journalId || '' })
    }, function (response) {
        // Accepted: the journal holds it (or there was nothing to register). Anything else is resent.
        if (response && response.type === 'success' && response.accepted === true) { forget(); return; }
        if (tell && !(response && response.type === 'success')) PosnicPro.alert('error', (response && response.message) || t('lang_efr_reprint_failed', 'The reprint could not be registered with the fiscal register. It is sent again automatically.'));
    }, function () {
        if (tell) PosnicPro.alert('error', t('lang_efr_reprint_failed', 'The reprint could not be registered with the fiscal register. It is sent again automatically.'));
    });
};

/* Unaccepted requests are sent again (same id) every minute and when the page
   loads, each only while its own branch is the active one: the server files a
   request under the branch it is sent from. */
PosnicPro.efrSettings.resendReprints = function () {
    var branch = String(PosnicPro.local.get('branch_id_set') || '');
    PosnicPro.efrSettings._pending().forEach(function (request) {
        if (String(request.branch || '') !== branch) return;
        PosnicPro.efrSettings._sendReprint(request, false);
    });
};
$(function () {
    setTimeout(PosnicPro.efrSettings.resendReprints, 5000);
    setInterval(PosnicPro.efrSettings.resendReprints, 60000);
});

/* The EFR printed the fiscal receipt on the fiscal printer (IT, PL, SK, LT, HU):
   a second receipt from Posnic would be one the law does not know. A rejected
   sale printed nothing fiscal, so the cashier still gets a (non-fiscal) receipt. */
PosnicPro.efrSettings.printedFiscally = function (efr) {
    return !!efr && efr.fiscal_printer === true && efr.status !== 'rejected';
};
