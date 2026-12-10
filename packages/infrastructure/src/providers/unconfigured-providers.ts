import {
  type InvoiceIssuer,
  type IssuedInvoice,
  type OpenFinanceProvider,
  type ProviderAccount,
  type ProviderBill,
  type ProviderCheck,
  type ProviderConnector,
  type ProviderInvestment,
  type ProviderItem,
  type ProviderMovement,
  type ProviderTransaction,
  ProviderNotConfiguredError,
} from '@cashdeck/application'

export class PluggyOpenFinanceProvider implements OpenFinanceProvider {
  async getItem(): Promise<ProviderItem> {
    throw new ProviderNotConfiguredError('Pluggy')
  }

  async listAccounts(): Promise<ProviderAccount[]> {
    throw new ProviderNotConfiguredError('Pluggy')
  }

  async listTransactions(): Promise<ProviderTransaction[]> {
    throw new ProviderNotConfiguredError('Pluggy')
  }

  async listBills(): Promise<ProviderBill[]> {
    throw new ProviderNotConfiguredError('Pluggy')
  }

  async listConnectors(): Promise<ProviderConnector[]> {
    throw new ProviderNotConfiguredError('Pluggy')
  }

  async listInvestments(): Promise<ProviderInvestment[]> {
    throw new ProviderNotConfiguredError('Pluggy')
  }

  async listInvestmentMovements(): Promise<ProviderMovement[]> {
    throw new ProviderNotConfiguredError('Pluggy')
  }
}

export class NotaasInvoiceIssuer implements InvoiceIssuer {
  readonly id = 'notaas'
  readonly numbering = 'ISSUER'

  async issue(): Promise<IssuedInvoice> {
    throw new ProviderNotConfiguredError('Notaas')
  }

  async get(): Promise<IssuedInvoice> {
    throw new ProviderNotConfiguredError('Notaas')
  }

  async cancel(): Promise<IssuedInvoice> {
    throw new ProviderNotConfiguredError('Notaas')
  }

  async download(): Promise<Uint8Array> {
    throw new ProviderNotConfiguredError('Notaas')
  }

  async check(): Promise<ProviderCheck> {
    return { ok: false, message: 'Notaas is not configured.' }
  }
}
