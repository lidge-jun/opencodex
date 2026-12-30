let mainAccountPlan: string | null = null;
let jwtPlanAttempted = false;

export function setMainAccountPlan(plan: string | null): void {
  mainAccountPlan = plan;
  if (plan === null) jwtPlanAttempted = false;
}

export function storedMainAccountPlan(): string | null {
  return mainAccountPlan;
}

export function jwtPlanAttemptAlreadyMade(): boolean {
  return jwtPlanAttempted;
}

export function beginJwtPlanAttempt(): void {
  jwtPlanAttempted = true;
}

export function storeJwtMainAccountPlan(plan: string): void {
  mainAccountPlan = plan;
}
