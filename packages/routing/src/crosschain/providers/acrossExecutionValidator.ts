import { Interface } from 'ethers';
import { getAcrossSpokePool, ACROSS_SPOKE_POOL_ABI } from '@elis/contracts';

const acrossInterface = new Interface(ACROSS_SPOKE_POOL_ABI);

export interface AcrossDepositValidation {
  sourceChainId: number;
  destinationChainId: number;
  target: string;
  approvalTarget: string;
  calldata: string;
  value: string;
  depositor: string;
  recipient: string;
  inputToken: string;
  outputToken: string;
  inputAmountRaw: string;
  expectedOutputAmountRaw: string;
  minimumOutputAmountRaw: string;
  sourceIsNative: boolean;
}

export function isValidAcrossDeposit(input: AcrossDepositValidation): boolean {
  try {
    const spokePool = getAcrossSpokePool(input.sourceChainId);
    if (
      input.target.toLowerCase() !== spokePool.toLowerCase() ||
      input.approvalTarget.toLowerCase() !== spokePool.toLowerCase()
    ) {
      return false;
    }

    const parsed = acrossInterface.parseTransaction({ data: input.calldata });
    if (!parsed || parsed.name !== 'depositV3') {
      return false;
    }

    const args = parsed.args;
    const outputAmount = BigInt(args[5].toString());
    const expectedOutputAmount = BigInt(input.expectedOutputAmountRaw);
    const minimumOutputAmount = BigInt(input.minimumOutputAmountRaw);
    const expectedValue = input.sourceIsNative ? BigInt(input.inputAmountRaw) : 0n;
    const quoteTimestamp = BigInt(args[8].toString());
    const fillDeadline = BigInt(args[9].toString());
    const exclusivityDeadline = BigInt(args[10].toString());

    return (
      args[0].toLowerCase() === input.depositor.toLowerCase() &&
      args[1].toLowerCase() === input.recipient.toLowerCase() &&
      args[2].toLowerCase() === input.inputToken.toLowerCase() &&
      args[3].toLowerCase() === input.outputToken.toLowerCase() &&
      BigInt(args[4].toString()) === BigInt(input.inputAmountRaw) &&
      outputAmount >= minimumOutputAmount &&
      outputAmount <= expectedOutputAmount &&
      BigInt(args[6].toString()) === BigInt(input.destinationChainId) &&
      BigInt(input.value) === expectedValue &&
      quoteTimestamp > 0n &&
      fillDeadline > BigInt(Math.floor(Date.now() / 1000)) &&
      exclusivityDeadline <= fillDeadline &&
      String(args[11]).toLowerCase() === '0x'
    );
  } catch {
    return false;
  }
}
