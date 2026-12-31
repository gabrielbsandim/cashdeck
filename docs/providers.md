# Provider adapters

Every external system sits behind a port from `packages/application`. The
adapters live in `packages/infrastructure` and are built by
`createProviders({ env, tenantId, secrets, vault, fetch, llm, deviceTokens })`.

## How credentials are found

Each adapter reads its credentials on every call through `CredentialResolver`,
in this order:

1. A sealed secret named `NAME@<entityId>` (for example `ASAAS_API_KEY@pj`).
2. A sealed secret named `NAME` for the whole tenant.
3. The environment variable `NAME`.

Secrets are stored with `SecretStore.put(tenantId, name, sealed)` and sealed
with `SecretVault.seal(value, name)`, so the vault context is the secret name.
A credential uploaded in the app therefore takes effect on the next call,
without a restart. When a required credential is missing the adapter throws
`ProviderNotConfiguredError` (the ladder records `NOT_CONFIGURED` and moves one
step down) and `check()` answers `{ ok: false, message: "<Provider> is not configured." }`.

Certificates and private keys are PEM text in the same store.

## Pix first

Most boletos now print a Pix BR Code too (bolepix). A rail pays by Pix when the
bill is `PIX_QR` or carries the optional `pixCode`; only then does it fall back
to the barcode. Before paying, the payload is parsed locally (`decodePix`): the
CRC must match, and a static code with a printed amount must equal the bill
amount, otherwise the attempt fails with `PIX_AMOUNT_MISMATCH`. A dynamic code
(with a location URL) is sent as the copy and paste string; none of the rails
asks the client to fetch the JWS behind the location, the provider resolves it.

Capture returns both codes: `CapturedBill.pixCode` is set next to
`paymentCode` when a boleto PDF or e-mail body has both. Gmail also pairs the
barcode read from an attached PDF with a Pix code printed in the body.

Codes are found in text without the model wherever there is text: e-mail
bodies and the text layer of PDFs (`PdfTextReader`, `unpdf`, one text item per
line). A BR Code candidate runs from `000201` to any `6304` plus four
characters, since that pattern can also appear inside the payload; every
candidate is checked with the CRC16 and the longest valid one wins. The model
fills only what the text did not give.

### Dynamic Pix codes (`JwsPixLocationResolver`)

A dynamic BR Code carries a location (field 26, sub-field 25) instead of the
amount. At capture the server GETs `https://<location>` (`accept:
application/jose`), with a 5 second timeout, and base64url-decodes the payload
of the compact JWS it answers. It reads `valor.final` (cobv, amount due today)
or `valor.original`, `calendario.dataDeVencimento` (cobv), `chave`,
`recebedor.nome` and `txid`. The JWS signature is **not verified**: the
charge only fills the amount, due date and payee of the bill, and the paying
rail resolves the same location again. Only a public host name is fetched (no
IP literal, port, credentials or single label host); a failure or an
unreadable answer never blocks the capture, which then needs `amountCents`
from the client (`AMOUNT_REQUIRED`). When the charge amount differs from the
barcode amount of a bolepix, the Pix half is dropped.

### Pix code uniqueness

Migration `20261011120000_bill_pix_code_unique` adds a partial unique index
on `(tenant_id, entity_id, pix_code)` for bills that are not cancelled. It
fails when open duplicates already exist; check before deploying with:

```sql
SELECT tenant_id, entity_id, pix_code, count(*) FROM bills
WHERE pix_code IS NOT NULL AND status <> 'CANCELLED'
GROUP BY 1, 2, 3 HAVING count(*) > 1;
```

## Reconciliation

Every rail also implements `RailStatusReader.status(externalId, scope)`
(`packages/application/src/ports/rail-status.ts`), which returns the outcome
plus `endToEndId` and `settledAt` when the provider reports them. The external
id is the one `pay` returned, prefixed by the resource where the provider has
several (`pix:`, `transfer:`, `bill:`, `pagamento:`, `darf:`).

A status read the provider refuses (any 4xx) throws a `ProviderError`, never a
failed payment: the bill keeps waiting, past the approval cutoff too, because
the bank may have paid it, and the next reconcile asks again.

## Adapters

### Pierre (`PierreProvider`, PreviewProvider)

| Credential | Use |
|---|---|
| `PIERRE_API_KEY` | sent as `Authorization: Bearer`; without it the preview feed is off |

- `listAccounts`: `GET /tools/api/get-accounts`; an account without
  `connectorName` is kept by hand in Pierre and skipped. A card balance comes
  back positive and is negated, like Pluggy's.
- `listTransactions`: `GET /tools/api/get-transactions` once per
  `accountType` (`BANK`, `CREDIT`) with `startDate`, `endDate` and
  `format=raw`, unpaged. Fields are Pluggy's in snake case (`account_id`,
  `payment_data`, `credit_card_data`); ids are prefixed `pierre:`. A card
  payment comes pending and again posted under another description, so a
  pending credit with a posted one of the same amount within 2 days is dropped.
- `requestRefresh`: `POST /tools/api/manual-update`; it answers at once and
  collects in the background, so its result is read on the next run.
- Docs: https://docs.pierre.finance/api-reference/rest/get-transactions,
  https://docs.pierre.finance/api-reference/rest/manual-update.

### Pluggy (`PluggyProvider`, OpenFinanceProvider)

| Credential | Use |
|---|---|
| `PLUGGY_CLIENT_ID`, `PLUGGY_CLIENT_SECRET` | `POST /auth` returns an API key sent as `X-API-KEY`, cached for two hours |
| `PLUGGY_CLIENT_ID_2`, `PLUGGY_CLIENT_SECRET_2` | Optional second Pluggy account, for a household whose connections outgrow one free account |

- With two accounts, `OpenFinanceLogins` asks each for an item in order and
  keeps the one that does not answer 403 or 404, per server instance. The
  second account registers the same webhook URL and token.

- `getItem`: `GET /items/{id}`; `connector.name`, `status`, `lastUpdatedAt`.
- `listAccounts`: `GET /accounts?itemId=` with `page`; a credit card balance is
  returned negative, since it is owed.
- `listTransactions`: `GET /v2/transactions` with `accountId`, `dateFrom`,
  `dateTo`, `pageSize`, following `next` (a URL whose `after` parameter is the
  cursor). The sign comes from `type` (`DEBIT` negative, `CREDIT` positive).
  A card payment can come twice, once on the bill it settles
  (`operationType: PAGAMENTO_FATURA`) and once on the next bill; the first copy
  is dropped when another credit of the same amount is within 2 days.
- Docs: https://docs.pluggy.ai/reference/auth-create,
  https://docs.pluggy.ai/reference/items-retrieve,
  https://docs.pluggy.ai/reference/accounts-list,
  https://docs.pluggy.ai/docs/item-lifecycle,
  https://unpkg.com/pluggy-sdk@0.90.0/README.md (cursor pagination).
- **Unconfirmed:** the `/v2/transactions` parameter names `dateFrom`, `dateTo`
  and `pageSize` (taken from the SDK README, not the reference); the `page`
  parameter on `/accounts`; the unit of `balance` (assumed reais).

### Asaas (`AsaasRail`, PF and PJ)

| Credential | Use |
|---|---|
| `ASAAS_API_KEY` | `access_token` header |
| `ASAAS_ENVIRONMENT` | `sandbox` or `production` (default) |

- BR Code: `POST /v3/pix/qrCodes/decode` first (refuses when `canBePaid` is
  false or `totalValue` is above the bill), then `POST /v3/pix/qrCodes/pay` with
  `qrCode.payload`, `value` and `externalReference` set to the idempotency
  key. Status: `GET /v3/pix/transactions/{id}`
  (`DONE` is paid, `REFUSED` and `CANCELLED` failed).
- Pix key: `POST /v3/transfers` with `operationType: PIX`, `pixAddressKey`,
  `pixAddressKeyType` and `externalReference` set to the idempotency key.
  Status: `GET /v3/transfers/{id}` with `endToEndIdentifier`.
- Boleto: `POST /v3/bill` with `identificationField` and `externalReference`
  set to the idempotency key. Status: `GET /v3/bill/{id}`.
- Every payment call also sends the idempotency key as an `Idempotency-Key`
  header.
- Lost answers: `findByReference` lists `GET /v3/pix/transactions`,
  `GET /v3/transfers` (Pix) or `GET /v3/bill` (barcode) with
  `?externalReference=<key>` and keeps only an item whose `externalReference`
  equals the key, so an ignored filter cannot match a different payment.
- Check and balance: `GET /v3/finance/balance` (`balance` in reais).
- Docs: https://docs.asaas.com/reference/pay-a-qrcode,
  https://docs.asaas.com/reference/decode-a-qrcode-for-payment,
  https://docs.asaas.com/reference/transfer-to-another-institution-account-or-pix-key,
  https://docs.asaas.com/reference/retrieve-a-single-transfer,
  https://docs.asaas.com/docs/bill.
- Confirmed live in production with a Pix key transfer: `/v3/finance/balance`
  as the check, `externalReference` on `/v3/transfers` and its filter on
  `GET /v3/transfers`, and the statuses `PENDING` (while waiting for
  authorization) and `DONE` with `endToEndIdentifier`. The transfer fee was 0.
  A transfer the withdrawal validation refused ends `FAILED` with
  `failReason` "Autorização externa foi recusada.", read by the rail as
  failed.
- **Unconfirmed:** the response fields of `GET /v3/bill/{id}` (`status`,
  `paymentDate`) and the `GET /v3/pix/transactions/{id}` path. Asaas documents
  no idempotency header for QR and bill payments, nor `externalReference` on
  `/pix/qrCodes/pay` and `/bill`, nor the `externalReference` filter on the
  QR and bill list endpoints. If
  Asaas ignores them, a lost answer is never resolved by the rail: the ladder
  still never resends it (it writes an `IN_FLIGHT` attempt before the call) and
  the bill falls to assisted with `IN_FLIGHT_UNRESOLVED`.

### Asaas top-up (`ManualTopUpFunder`, PF)

No provider moves money into the personal Asaas account: Mercado Pago enables
Payouts only through a commercial agreement, so the account is topped up by
hand with a Pix from the bank, sized by the "Abastecer o Asaas" card (the
monthly average of `GET /home/personal/funding`). The `ReserveFunder` port is
kept for the check before each personal Asaas payment: `ManualTopUpFunder`
reads the Asaas balance (`AsaasRail.balanceCents`) and, when it falls short,
fails the round with a reason that asks for a top-up, so the bills fall to
assisted with `RESERVE_FUNDING_FAILED`. `LOW_BALANCE` warns the day before a
ladder run that the reserve account of the entity does not cover.

### Asaas account (`AsaasStatementProvider`, PF)

The Asaas account shows up as a connected checking account, read like a bank
feed. `RailAccountRouter` sends every item id `asaas:<entityId>` to
`AsaasStatementProvider`, `inter:<entityId>` to `InterStatementProvider`
(below) and the rest to Pluggy, so the account syncs with the Open Finance
code: balance, statement, bill settlement and categorization.

- An entity gets the account once its routes go through Asaas and the rail is
  enabled. Today that is PF only, since PJ pays through Inter and C6. Without
  Asaas credentials the entity is skipped quietly. The account starts as the
  reserve unless the entity already has one.
- `listAccounts`: `GET /finance/balance`, plus `GET /myAccount/accountNumber`
  for the last four digits; a failure there leaves the suffix empty.
- `listTransactions`: `GET /financialTransactions` with `startDate`,
  `finishDate`, `offset` and `limit=100`, paged while `hasMore`. `value` comes
  signed; ids are prefixed `asaas:`.
- The `preview-sync` cron syncs it five times a day and opens it on the first
  run; the daily Open Finance sync reads it again. The home sync time leaves it
  out, so a stale bank feed still shows.

### Inter account (`InterStatementProvider`, PJ)

The Inter Empresas account is read the same way as the Asaas one:
`RailAccountRouter` sends every item id `inter:<entityId>` to
`InterStatementProvider`, with the credentials and the cached client of
`InterEmpresasRail`. An entity gets it once its routes go through Inter and
the rail is enabled, which today is PJ only. Without Inter credentials the
entity is skipped quietly. The account starts as the reserve unless the entity
already has one, so `LOW_BALANCE` checks the PJ bills of tomorrow's ladder run
against the Inter balance, and `TAX_RESERVE_SHORT` checks it against the month's
tax guides. The home sync time leaves it out, as it does the Asaas one.

- `listAccounts`: `GET /banking/v2/saldo`; the balance is `disponivel`.
- `listTransactions`: `GET /banking/v2/extrato/completo` with `dataInicio`,
  `dataFim`, `pagina` and `tamanhoPagina=500`, paged until `ultimaPagina`.
  `valor` is a string, signed by `tipoOperacao` (`C` credit, `D` debit); ids
  are `inter:<idTransacao>`; `dataInclusao` is Brasilia time.
- A range of 90 days or more between its dates answers 400 ("Período máximo
  entre as datas é de 90 dias"), so longer ranges are read in windows of at
  most 89 days. Measured on production on 2026-12-16, as was the error body.
- Each call times out after 20 seconds, and a failure names the window and
  page it lost, except a dropped connection or a refused token request, which
  keep their own error. A dropped connection, 429, 502, 503 or 504 is read again after 1 and 4 seconds
  (`retryRead`), since the app waits 30 seconds for a sync; a timeout is not,
  and payments are never sent again by it.

### Inter Empresas (`InterEmpresasRail`, PJ)

| Credential | Use |
|---|---|
| `INTER_CLIENT_ID`, `INTER_CLIENT_SECRET` | OAuth client credentials at `/oauth/v2/token` |
| `INTER_CERT`, `INTER_KEY` | mTLS client certificate and key (PEM) |
| `INTER_ACCOUNT` | optional `x-conta-corrente` |
| `INTER_ENVIRONMENT` | `sandbox` or `production` (default) |

- BR Code: `POST /banking/v2/pix` with `destinatario.tipo: PIX_COPIA_E_COLA`
  and `x-id-idempotente`, which must be a UUID here (measured on production on
  2026-12-18), so the rail derives one from our idempotency key. `tipoRetorno`
  `APROVACAO` means the account requires approval in the bank. Status: `GET /banking/v2/pix/{codigoSolicitacao}`
  (`transacaoPix.status` `PAGO`, `endToEnd`).
- Pix key: same endpoint with `destinatario.tipo: CHAVE`.
- Boleto, DAS and DARF with barcode: `POST /banking/v2/pagamento` with
  `codBarraLinhaDigitavel`, `valorPagar`, `dataVencimento`. Status:
  `GET /banking/v2/pagamento?codigoTransacao=`.
- DARF without barcode: `POST /banking/v2/pagamento/darf`; the guide fields
  (`cnpjCpf`, `codigoReceita`, `periodoApuracao`, `referencia`, `nomeEmpresa`)
  come from the injected `darfDetails(bill)`. Status:
  `GET /banking/v2/pagamento/darf?codigoSolicitacao=`.
- Check: `GET /banking/v2/saldo`.
- Docs: https://developers.inter.co/references/banking,
  https://developers.inter.co/references/token. Request and response shapes
  were taken from the types generated from Inter's `banking.json` spec in
  https://github.com/unfoldingcx/inter.js.
- The error body is `title`, `detail` and `violacoes[].razao` (measured on the
  statement). **Unconfirmed:** whether `x-id-idempotente` is honoured on boleto
  and DARF payments.

### C6 Empresas (`C6EmpresasRail`, PJ step 2, and `C6DdaBillSource`)

| Credential | Use |
|---|---|
| `C6_CLIENT_ID`, `C6_CLIENT_SECRET`, `C6_CERT`, `C6_KEY` | OAuth client credentials over mTLS |
| `C6_TOKEN_URL` | token endpoint, default `<host>/v1/auth/` |
| `C6_UPLOADER_NAME` | `uploader_name` on submit, default `Cashdeck` |
| `C6_ENVIRONMENT` | `sandbox` or `production` (default) |

- `POST /v1/schedule_payments/decode` with one item (`content` is the BR Code,
  the Pix key or the barcode), `GET /{group_id}/items` to catch decode errors,
  then `POST /submit`. The outcome is `PENDING_APPROVAL` until someone approves
  the batch in C6 web banking. Tax guides are never sent.
- DDA: `GET /v1/schedule_payments/query` lists open bills for the company.
  `content` is the barcode; the Pix code of a bolepix is read from the first
  of `pix_qr_code`, `pix_copy_paste`, `pix_code`, `qr_code` or `emv` that
  holds a valid BR Code.
- Docs: https://developers.c6bank.com.br/yamls/schedule-payments.yaml.
- Auth: `POST /v1/auth/` over mTLS with a form body (`client_id`,
  `client_secret`, `grant_type=client_credentials`), per the authentication
  spec. The token lasts 300 seconds. Every schedule-payments call carries the
  optional `partner-software-name` and `partner-software-version` headers.
- Item status: `READ_DATA` is waiting for approval, `SCHEDULED` and
  `PROCESSING` are approved and in flight, `PROCESSED` is paid, and `ERROR`,
  `DECODE_ERROR` and `SCHEDULING_CANCELLED` are failures.
- Sandbox: `C6_ENVIRONMENT=sandbox` points at
  `https://baas-api-sandbox.c6bank.info`, open on weekdays only. The roteiro
  runner `pnpm -C packages/infrastructure c6:roteiro` exercises auth,
  schedule payments and statement against it and writes each status and body.
- **Unconfirmed:** whether the DDA query returns the Pix code of a bolepix at
  all, and under which field name; the spec lists none.

### Gmail (`GmailBillSource`)

| Credential | Use |
|---|---|
| `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REFRESH_TOKEN` | OAuth refresh at `https://oauth2.googleapis.com/token`, per entity |

- `GET /gmail/v1/users/me/messages?q=after:<since> {boleto fatura ...}`, then
  `messages/{id}?format=full` and `messages/{id}/attachments/{id}`.
- PDF and image attachments go through `BillExtractor`: the PDF text layer is
  scanned for both codes first, then an LLM call with a response schema asks
  for the digitable line, the Pix copy and paste code, payee, amount and due
  date. The body text is scanned for both codes with regular expressions and
  completes the first attachment bill it does not contradict.
  Every code is validated with the domain decoders (check digits, BR Code CRC)
  and dropped when it does not validate.
- Docs: https://developers.google.com/gmail/api/reference/rest/v1/users.messages/list,
  https://developers.google.com/identity/protocols/oauth2/web-server#offline.

### Sefin Nacional (`packages/infrastructure/src/invoices/sefin`)

Direct emission in the national NFS-e standard with the company's own A1
certificate, no intermediary. `SefinNacionalIssuer` (`sefin-issuer.ts`, id
`sefin`, numbering `DPS`) implements `InvoiceIssuer`. `NFSE_ISSUER=sefin`
makes it take new invoices (Notaas stays the default) and `SEFIN_ENVIRONMENT`
picks `restricted` (default) or `production`. Both issuers are always built:
reading, cancelling and downloading an invoice go to the issuer recorded on
it, so Notaas invoices keep working after the switch.

- DPS numbering: an issuer with `numbering: 'DPS'` gets a number reserved by
  `InvoiceRepository.reserveDpsNumber` before `issue` runs, one per invoice,
  sequential per entity and series. The app uses series `1`; the national web
  issuer uses `70000`, so the two never collide. Notaas numbers by itself.
  The reservation compares the draft's service code, competence and export
  flag with what the fiscal check read; a draft where one of them changed in
  between gets no number and issuing answers 409, so it stays editable.
- Every `InvoiceIssuer` call after `issue` carries the invoice's
  `{ tenantId, entityId }` (`check` the company's), so an issuer loads that
  entity's certificate or key. A `get` may answer with a new `externalId`
  (the Sefin's DPS id becomes the access key), which the invoice adopts.

- `readPkcs12` opens the A1 (`.pfx` in base64 plus password) and returns the
  key, the leaf certificate, the CNPJ from the e-CNPJ subject and the expiry.
  Errors are `ValidationError` with fixed messages, never the password.
- `signDps` builds the DPS in layout 1.02 (NT 009 releases 1 to 3:
  `finNFSe` at the root, `indDest` 0 after `toma`, `vFatura` in `comExt`),
  domestic or export (`comExt`, tomador by NIF or `cNaoNIF`, `endExt`,
  `tribISSQN` 3 with `cPaisResult`), and signs `infDPS` with enveloped XMLDSig
  (RSA-SHA256, C14N). The XML is written in canonical form directly; the
  digest covers `infDPS` with the namespace it inherits from `DPS`, which is
  what C14N of the sent subtree yields.
- An export takes its result country from `resultCountryCode`, else the
  foreign tomador address or `placeOfServiceCountryCode`, and is refused
  without one; a missing place of service falls back to the provider's city.
- `dpsInputFrom` maps an issuer draft to the DPS: `restricted` is `tpAmb` 2,
  competence `YYYY-MM` is the first of that month in Brazil and may not be
  after the issue month, opSimpNac is 3 for Simples, 2 for MEI and 1
  otherwise. The tomador is the client's CPF or CNPJ, check digits verified
  and letters kept, or for an export its tax id as the NIF with the client
  country as result country and the provider's city as place of service. An
  export to a client without a tax id goes as `cNaoNIF` 2 with the stored
  client address as `endExt`, the client country as `cPais`; a client with a
  NIF and an address sends both. A domestic draft without a valid tax id, an
  export with neither a tax id nor an address, an export to BR, a currency
  without a BACEN code or a foreign total without its BRL amount is refused. `sefinIssuedAt`
  backs `dhEmi` off 60 s but not past midnight, and `sefinPayload` gzips the
  XML declaration plus the signed DPS into `dpsXmlGZipB64`.
- `dpsIdFor` is `DPS` + IBGE city (7) + `2` + CNPJ (14, letters kept) +
  series (5) + number (15), knowable before signing, which is what makes a
  retry idempotent.
- `signCancellationEvent` builds `pedRegEvento` 101101 (reason 15 to 255
  characters, `cMotivo` 9 unless given).
- `SefinNacionalIssuer` reads the entity's `NFSE_CERTIFICATE` credential
  (`{ base64, password }`) and refuses, before any call, a certificate whose
  CNPJ is not the draft's `fiscal.cnpj` or, on cancel, the one inside the
  access key: the resolver may fall back to a tenant-wide certificate.
  `issue` asks `HEAD /dps/{id}` before every POST, so a retried draft never
  issues twice. Both DPS routes take the 42 characters after the `DPS`
  prefix; the full id answers 400 `E2400`. After a 4xx, a 5xx, a timeout or an unreadable 2xx it asks
  HEAD again: found is read through `GET /dps/{id}`, a 4xx not found ends
  `REJECTED` with the Sefin code and message in `rejection` (audited, and the
  DPS number stays used), and a refusal or lost answer the HEAD cannot
  settle stays `PROCESSING` under the DPS id. `get` takes a DPS id (`GET /dps`, 404 stays
  `PROCESSING`) or an access key (`GET /nfse`, then the ADN events say
  whether it is `CANCELLED`); any other id is refused. A failed or unsure
  cancellation event is checked against the ADN events before it throws.
  `download` reaches only the Sefin and ADN hosts of the configured
  environment (in production also the 1.01 root `/SefinNacional`, for urls
  stored before the move) and returns the NFS-e XML; `pdfUrl` stays null and `renderPdf`
  draws the DANFSe from that XML.
- Rules the builder follows: `pAliq` is never sent (E0625 and E0631 forbid it
  without ISS withholding); an ME or EPP must send `pTotTribSN` (E0712 forbids
  `indTotTrib`), so the use case refuses one without its Simples rate.
- Before reserving a DPS number, issuing refuses with 422 a setup without the
  municipal registration, `cityCode` or `cTribNac`, an invoice service code
  that is not the LC 116 item `cTribNac` opens with, and a Simples Nacional
  company whose rate is unknown (no declared annex and under twelve months of
  payroll), and whatever the issuer's `validate` refuses in the draft (an
  unmapped currency, an invalid client tax id). The check runs again after the reservation; a setup or annex change
  that lands in between is refused then, and the draft keeps its number for
  the retry once fixed. The rate is the effective one of the invoice's market,
  from that market's RBT12 (LC 123/2006 art. 3, par. 15), and the draft
  carries it in `fiscal`.
- The DANFSe is the emitter's to render since NT 008/2026; the Sefin serves
  no PDF. `GET /invoices/{id}/pdf` renders it on every request from the
  stored XML (fetched first when missing) with `@react-pdf/renderer`, and
  never stores it, so a cancelled note always carries the `CANCELADA` stamp.
  It also prints the IBS/CBS block when the note has one, the "no legal
  value" stamp on a restricted note and the Lei 12.741 line from
  `pTotTribSN`.
- `SefinClient` talks to `sefin.nfse.gov.br/v2` (production, the layout 1.02
  endpoints; `/SefinNacional` there serves only 1.01 during the transition) or
  `sefin.producaorestrita.nfse.gov.br/SefinNacional` (restricted, already
  1.02), and to the ADN
  `/contribuintes` for the events of a key, over `node:https` with the A1 as
  the client certificate and a 30 s timeout. A failure is a
  `SefinTransportError`: `unreachable` only when the request never left
  (refused, DNS, TLS handshake, or a key, certificate or path node refuses
  before connecting), `timeout`, or
  `indeterminate` for anything else, which a caller must check with
  `HEAD /dps/{id}` before sending again. Messages name the method and path,
  never the certificate or the body.
- `readNfse` reads `chaveAcesso` and the gzip+base64 NFS-e (capped at 5 MB
  decompressed) with its `nNFSe`; `readRejections` lists the `erros` or
  `erro` entries; `hasCancellationEvent` reads the ADN events list for a
  cancellation or substitution (101101, 105102, 105104, 305101).
- The same class implements `NfseDistribution`: `after(nsu, scope, taxId)`
  asks the ADN for the company's documents after an NSU
  (`GET /contribuintes/DFe/{NSU}?lote=true&cnpjConsulta=`, mTLS with the same
  certificate, refused when its CNPJ is not the company's). `readDistribution`
  keeps the notes the company issued (key, number, competence, `vServ`
  cents, export flag, DPS id, `dhEmi` date, LC 116 item of `cTribNac`,
  `xDescServ`, taker with its foreign address, and the `comExt` currency and
  amount when mapped) and the keys of cancellation events; 404 E2220/E2230 is
  an empty lot. A 429, 502, 503 or 504, and any transport failure but a
  timeout, is read again after 2, 8 and 20 seconds (`retryRead`). The
  `nfse-import` cron, twice a day, stores them as invoices
  (`makeNfseImport`, cursor in the `nfse-distribution` document). It does
  not depend on `NFSE_ISSUER`, but only `SEFIN_ENVIRONMENT=production` reads
  the real notes.
- Schemas: the official 1.02 XSD set (esquemas-xsd-v1.02-20261208) vendored in
  `packages/infrastructure/test/xsd` validates every built DPS and the
  cancellation event in the tests. The cancellation event also declares 1.02.

### Notaas (`NotaasIssuer`, InvoiceIssuer)

| Credential | Use |
|---|---|
| `NOTAAS_API_KEY` | `x-api-key` header |
| `NOTAAS_ALIQUOTA_ISS` | ISS rate for domestic invoices until twelve months of payroll let the app compute it |
| `NOTAAS_LOCAL_PRESTACAO` | optional IBGE code of the place of service |
| `NOTAAS_EXPORT_COUNTRY` | ISO2 country of export clients, default `US` |
| `NOTAAS_WEBHOOK_SECRET` | HMAC secret of the webhook (see [Webhooks](#webhooks)) |

- `POST /api/v1/emitir` (`tomador`, `servico.codigo`, `valores.total`,
  `valores.aliquotaIss`, `competencia` = the invoice's competence month,
  `referencia` = idempotency key), answers
  202 with `invoiceId`. `GET /invoices/{id}/status` maps `queued` and
  `processing` to PROCESSING, `issued` to ISSUED (with `numeroNfe`, `pdfUrl`,
  `xmlUrl`), `error` to REJECTED, `cancelled` to CANCELLED.
  `POST /cancelar` with `invoiceId` and `motivo` (15 to 255 characters).
- `download(url)` fetches the PDF and XML URLs from the status answer; the
  `x-api-key` header is sent only when the URL is on the Notaas origin. Every
  call resolves `NOTAAS_API_KEY` in the invoice's scope, as the issue did.
- Exports: `valores.exportacao.codigoMoeda` (BACEN code: USD 220, EUR 978) and
  `valorServicoMoeda`; `valores.total` is the BRL amount from
  `InvoiceDraft.brlAmountCents`.
- Webhook: `X-Notaas-Signature: sha256=<hex HMAC-SHA256 of the raw body>`;
  dedupe deliveries by `X-Notaas-Delivery`.
- Check: `GET /api/v1/webhooks/endpoints`.
- Docs: https://docs.notaas.com.br/docs/endpoints,
  https://docs.notaas.com.br/docs/webhooks.
- **Unconfirmed:** whether `referencia` deduplicates a retried emission; the
  required export fields `modoPrestacao` and `vinculoPartes`; coverage of the
  reference municipality; whether the document URLs need the API key or are
  public links.

### Firebase Cloud Messaging (`FcmNotifier`, Notifier)

| Credential | Use |
|---|---|
| `FCM_SERVICE_ACCOUNT_JSON` | service account JSON (`project_id`, `client_email`, `private_key`) |

- An RS256 JWT is exchanged at `https://oauth2.googleapis.com/token` for a token
  with the `firebase.messaging` scope, then
  `POST /v1/projects/{project}/messages:send` once per device token. Device
  tokens come from the injected `deviceTokens(tenantId)`; a token answered with
  404 or `UNREGISTERED` is passed to `onInvalidToken` for removal.
- Docs: https://firebase.google.com/docs/cloud-messaging/send/v1-api,
  https://developers.google.com/identity/protocols/oauth2/service-account.

## Webhooks

`POST https://<api domain>/api/webhooks/<provider>`. The routes skip the bearer
token and authenticate each call with the provider's own proof, compared in
constant time. A failed check, or a secret that is not configured, answers 401.
Event ids go into `webhook_events` (unique per tenant, provider and event id),
so a replay answers 200 and does nothing. The reader in
`packages/infrastructure/src/webhooks` only turns the body into a signal; the
work re-reads the provider API (rail status, Pluggy item, Notaas invoice), so
an authentic body can trigger a refresh but never settle a payment by itself.
The crons stay the backstop.

### Secrets

Each secret goes through `CredentialResolver` like any other credential. The
payloads carry no entity hint, so the default is one secret per provider for
the tenant (`NAME`, sealed in the app or in the environment). When the
personal and company entities use separate provider accounts, register each
URL with `?entity=<entityId>` and store `NAME@<entityId>`: the entity named in
the URL picks its own secret first and falls back to `NAME`. The query only
selects which secret to check against, so it grants nothing by itself.

| Provider | URL to register | Secret | Proof |
|---|---|---|---|
| Asaas | `/api/webhooks/asaas` | `ASAAS_WEBHOOK_TOKEN` | the `authToken` set on the webhook, sent back in `asaas-access-token` |
| Inter Empresas | `/api/webhooks/inter?token=<secret>` | `INTER_WEBHOOK_TOKEN` | the token in the registered URL (or the `x-cashdeck-webhook-token` header) |
| Pluggy | `/api/webhooks/pluggy?token=<secret>` (event `all`) | `PLUGGY_WEBHOOK_SECRET` | the token in the registered URL (or the `x-cashdeck-webhook-token` header); the dashboard form has no header field |
| Notaas | `/api/webhooks/notaas` | `NOTAAS_WEBHOOK_SECRET` | `X-Notaas-Signature: sha256=<hex HMAC of the raw body>` |

### What each event does

- **Asaas:** the event `id` is the event id (a SHA-256 of the body when
  absent). A body with `transfer.id`, `bill.id` or `pixTransaction.id`
  reconciles the `ASAAS` attempt whose external id ends in that id
  (`transfer:<id>`, `bill:<id>`, `pix:<id>`); anything else is ignored. Asaas
  pauses the queue after 15 consecutive failed deliveries, which is why the
  route answers before the work. Docs:
  https://docs.asaas.com/docs/receba-eventos-do-asaas-no-seu-endpoint-de-webhook.
- **Inter Empresas:** the body is an array (or one object) of payment items;
  `codigoSolicitacao` or `codigoTransacao` reconciles the `INTER_EMPRESAS`
  attempt (`pix:`, `pagamento:`, `darf:`). Each item's event id is the SHA-256
  of the item, so a new status of the same payment is processed again.
- **Pluggy:** `item/updated`, `transactions/created`, `transactions/updated`
  and `transactions/deleted` sync the connection with that `itemId`; other
  events are stored and ignored. The event id is `eventId`. Docs:
  https://docs.pluggy.ai/docs/webhooks.
- **Notaas:** `data.invoiceId` (or `invoiceId`) refreshes that invoice with
  `GET /invoices/{id}/status` and stores the PDF and XML once issued. The event
  id is `X-Notaas-Delivery`.

### Asaas withdrawal validation

`POST /api/webhooks/asaas/withdrawal` answers Asaas's withdrawal validation
mechanism, which holds every API transfer, bill payment and QR code payment
until the endpoint approves it. It replaces the authorization by SMS or app
token that an API transfer otherwise waits for. The proof is the same
`ASAAS_WEBHOOK_TOKEN` in `asaas-access-token`, with `?entity=` as above.

- The body is `{ type, <object> }`: `TRANSFER` with `transfer`, `BILL` with
  `bill`, `PIX_QR_CODE` with `pixQrCode`. It carries no `externalReference`,
  so the object `id` is matched to the `ASAAS` attempt stored as
  `transfer:<id>`, `bill:<id>` or `pix:<id>`.
- Approved (`{"status":"APPROVED"}`) only when that attempt's latest row is
  `SUBMITTED`, `value` equals its amount, its bill exists and the entity's kill
  switch is off. Anything else answers `{"status":"REFUSED","refuseReason":
  <code>}` with `UNKNOWN_OPERATION`, `NOT_PENDING`, `AMOUNT_MISMATCH` or
  `KILL_SWITCH`, and Asaas fails the operation. Other types (refunds,
  splits, phone recharges) are always refused.
- Every decision is audited as `payment.withdrawal_check`.
- A lost answer leaves the attempt `IN_FLIGHT` with no id, so its validation
  is refused and the operation cancelled; reconciliation then reads it as
  failed. A wrong refusal costs a payment by hand; a wrong approval could pay
  twice.
- Asaas calls about five seconds after the request, and cancels after three
  failed calls. The ladder writes the attempt with its id as soon as the rail
  answers, well inside that window.
- Set up from the panel (Integrations, Security mechanisms) with no call to
  support. With "validate withdrawals made in the interface" off, only API
  operations are sent here; the Asaas site and app keep the SMS or app token.
- Confirmed live in production with Pix key transfers: a payment the ladder
  sent from a chat Pix was approved and settled `DONE` with no authorization
  in the app, so `transfer.id` is the id `/v3/transfers` answered; a transfer
  made outside the ladder, with no attempt to match, was refused within
  seconds.
- Docs: https://docs.asaas.com/docs/mecanismo-para-validacao-de-saque-via-webhooks.

### Unconfirmed

- Asaas: that a Pix QR code payment is reported through transfer events, and
  the name of the bill payment object (`bill`).
- Asaas withdrawal validation: that `pixQrCode.id` is the id
  `/pix/qrCodes/pay` answered, and that `bill.id` is the id `/bill` answered.
- Inter: the payload fields. Registration was confirmed live:
  `PUT /banking/v2/webhooks/{tipoWebhook}` for `pix-pagamento` and
  `boleto-pagamento` answers 204 under the `webhook-banking.write` scope, and
  `GET` returns the URL with its query string intact. Inter calls over
  mTLS presenting its own certificate, which a Vercel function cannot verify,
  so the URL token is the only proof.
- Pluggy: signs nothing; the documented alternative is allowlisting its source
  IP, which the route does not do.
- Notaas: the event names and the `data.invoiceId` field.
