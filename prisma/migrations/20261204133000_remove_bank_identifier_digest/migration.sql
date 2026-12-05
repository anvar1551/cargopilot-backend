-- PostgreSQL also removes the column's dependent unique index in this statement.
-- Keep historical masks, bank IDs and all scoped account relationships.
ALTER TABLE public."FinanceBankAccount" DROP COLUMN "accountIdentifierHash";
