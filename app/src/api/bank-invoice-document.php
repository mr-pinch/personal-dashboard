<?php

// GET /api/bank/invoice/<connection>/<eInvoiceId>/document[?format=pdf|png|html|mhtml][&doc=<n>]
// -> the saved document, inline (mhtml as a download). Without format: the best one
// there is (pdf, png, jpg, html, mhtml; jpg: a manual invoice's picture; connection "manual" for those). doc: the n-th (0-based, documentList's index) document
// of a multi-document invoice (always a PDF). HTML is sent with a CSP sandbox (no scripts, nothing
// loaded): it is the bank site's own page. $bankConnection and $bankInvoiceId are set
// by the router. Only real files below the invoices dir are read.
$device = requireBankingDevice('invoice-document');
bankRequireMethod('GET');
if (!bankValidConnectionId($bankConnection) || !bankValidEInvoiceId($bankInvoiceId)) {
    bankRefuse($device, 'invoice-document', 'invalid', array('field' => 'path'), 'Not a connection id and eInvoiceId.', 400);
}
$format = $_GET['format'] ?? null;
if ($format !== null && (!is_string($format) || !in_array($format, BANK_EFAKTURA_DOC_EXTS, true))) {
    bankRefuse($device, 'invoice-document', 'invalid', array('field' => 'format'), 'format must be one of: ' . implode(', ', BANK_EFAKTURA_DOC_EXTS) . '.', 400, $bankConnection);
}

$doc = $_GET['doc'] ?? null;
if ($doc !== null && (!is_string($doc) || preg_match('/^(0|[1-9][0-9]?)$/D', $doc) !== 1 || ($format !== null && $format !== 'pdf'))) {
    bankRefuse($device, 'invoice-document', 'invalid', array('field' => 'doc'), 'doc must be a document index (0-99) of a PDF.', 400, $bankConnection);
}

$base = bankInvoicesBase();
try {
    $item = $base === null ? null : bankEfakturaFind($base, $bankConnection, $bankInvoiceId);
} catch (HttpException $e) {
    bankRefuse($device, 'invoice-document', 'refused', array('eInvoiceId' => $bankInvoiceId, 'message' => $e->getMessage()), $e->getMessage(), $e->getCode(), $bankConnection);
}
if ($doc !== null) {
    $ext = 'pdf';
    $path = $item === null ? null : bankEfakturaDocPath($item, (int)$doc);
} else {
    $docs = $item === null ? array() : bankEfakturaItemDocs($item);
    $ext = $format ?? (array_keys($docs)[0] ?? null);
    $path = $ext === null ? null : ($docs[$ext] ?? null);
}
$real = $path === null ? false : realpath($path);
if ($real === false || $base === null || !str_starts_with($real, $base . '/') || !bankRealFile($path)) {
    bankRefuse($device, 'invoice-document', 'not-found', array('eInvoiceId' => $bankInvoiceId, 'format' => $format), $item === null ? 'No saved eFaktura ' . $bankInvoiceId . ' at ' . $bankConnection . '.' : 'No ' . ($format ?? '') . ' document saved for this eFaktura.', 404, $bankConnection);
}

bankAudit(array(
    'connection' => $bankConnection, 'action' => 'invoice-document', 'device' => bankDeviceLabel($device),
    'outcome' => 'ok', 'details' => array('eInvoiceId' => $bankInvoiceId, 'format' => $ext) + ($doc !== null ? array('doc' => (int)$doc) : array()),
));
$types = array('pdf' => 'application/pdf', 'png' => 'image/png', 'jpg' => 'image/jpeg', 'html' => 'text/html; charset=utf-8', 'mhtml' => 'multipart/related');
http_response_code(200);
header('Content-Type: ' . $types[$ext]);
header('Content-Disposition: ' . ($ext === 'mhtml' ? 'attachment' : 'inline') . '; filename="' . $bankInvoiceId . ($doc !== null ? '-' . ((int)$doc + 1) : '') . '.' . $ext . '"');
header('Cache-Control: no-store');
header('X-Content-Type-Options: nosniff');
if ($ext === 'html' || $ext === 'mhtml') {
    header("Content-Security-Policy: sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'");
}
header('Content-Length: ' . filesize($real));
readfile($real);
