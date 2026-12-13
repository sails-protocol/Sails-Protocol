-- AlterEnum: expand only. Nothing may use the new value in this migration (PostgreSQL refuses it in the same transaction).
ALTER TYPE "EscrowType" ADD VALUE 'MULTISIG_TAPROOT';
