/** Shared exercise grades. These describe task depth, not an automatic hiring verdict. */
export const GRADES = Object.freeze([
  Object.freeze({ id: 'junior', title: 'Junior', description: 'Явные требования, основной сценарий и базовые ограничения.' }),
  Object.freeze({ id: 'middle', title: 'Middle', description: 'Самостоятельное решение, исключения и согласованность данных и контрактов.' }),
  Object.freeze({ id: 'middle_plus', title: 'Middle+', description: 'Конкуренция, повторы, частичные сбои и обоснование компромиссов.' }),
  Object.freeze({ id: 'senior', title: 'Senior', description: 'Границы системы, эволюция решения, восстановление и управляемые риски.' }),
]);
export const GRADE_IDS = Object.freeze(GRADES.map(grade => grade.id));
export const isGrade = value => GRADE_IDS.includes(value);
export const gradeTitle = value => GRADES.find(grade => grade.id === value)?.title ?? 'Без грейда';
