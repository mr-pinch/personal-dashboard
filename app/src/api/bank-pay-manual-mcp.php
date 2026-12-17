<?php

// POST /api/bank/mcp-pay/manual {invoices: [ids]} -> {job} (MCP bank_manual_pay)
//: starts payManual with params origin 'mcp' on the invoices' paying
// bank, which must sign each payment with its own BankID showing it (feature
// bankIdPerPayment); the app's approval question is skipped, BankID is the approval.
// Each payment and the batch at most maxMcpPaymentNok. Over MCP only (bankMcpPay()).
$device = requireBankingDevice('job-request');
bankRequireMethod('POST');
jsonOut(bankMcpPay($device, 'manual'));
