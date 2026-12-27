import type {Fact} from "./types/index.js";

export function financialSector(facts:Pick<Fact,"metric">[]){
  if(facts.some(f=>["netInterestIncome","interestEarned"].includes(f.metric))) return "Bank";
  if(facts.some(f=>["earnedPremium","netPremium"].includes(f.metric))) return "Insurance";
}
