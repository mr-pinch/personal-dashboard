<?php

// POST /api/bank/mcp-pay/efaktura {invoices: [ids]} -> {job} (MCP bank_efaktura_pay)
//: starts pay with params origin 'mcp' on the invoices' paying bank
// (feature payments); the app's approval question is skipped: the bank's own approval
// (BankID; a password asked there is typed in the app; SpareBank 1 may approve a
// pre-approved recipient without BankID) is the approval. Each payment and the batch at most
// maxMcpPaymentNok. Over MCP only (bankMcpPay()).
$device = requireBankingDevice('job-request');
bankRequireMethod('POST');
jsonOut(bankMcpPay($device, 'efaktura'));
