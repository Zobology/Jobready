export const specialties = {
  'Inspection & testing': [
    'PAUT PCN Level 2', 'PCN Level 3', 'NDT Level 3', 'Visual testing (VT) technician',
    'Electromagnetic testing expert', 'Ultrasonic testing (UT)', 'Radiographic testing (RT)',
    'Magnetic particle testing (MT)', 'Liquid penetrant testing (PT)', 'Pressure vessel inspection',
  ],
  'Plant & machinery': [
    'Boiler expert', 'Turbine expert', 'Turbine rotor balancing', 'Generator expert',
    'Rotating equipment expert', 'Vibration monitoring', 'Mechanical engineer',
    'Maintenance engineer', 'Commissioning engineer',
  ],
  'Materials & fabrication': [
    'Corrosion specialist', 'Metallurgy specialist', 'Cathodic protection', 'Welding expert',
    'Coating inspection', 'CNC machining', 'Materials engineer',
  ],
  'Design & controls': [
    'Control & instrumentation (C&I) expert', '3D modelling expert', 'Electrical engineer',
    'PLC & SCADA automation', 'Process engineer', 'Validation engineer', 'Quality assurance (QA/QC)',
  ],
}

const industries = {
  'Power & energy': /power|energy|solar|wind|turbine|boiler|generator/,
  'Oil, gas & chemicals': /petro|refiner|\boil\b|\bgas\b|chemical|pipeline/,
  'Metals & fabrication': /metal|steel|weld|fabricat|foundr|casting|alumin/,
  'Automotive & transport': /automotive|automobile|vehicle|rail|shipbuild|aerospace/,
  'Electrical & automation': /electr|automation|instrument|robot|\bplc\b/,
  'Machinery & equipment': /machin|equipment|pump|compressor|motor|gear/,
  'Construction & infrastructure': /construct|infrastructure|cement|building/,
  'Inspection & engineering services': /inspection|testing|\bndt\b|engineering|maintenance/,
  'General manufacturing': /manufactur|factory|production/,
}
export const categories = [...Object.keys(industries), 'Other']
export function suggestCategory(description: string) {
  return Object.entries(industries).find(([, pattern]) => pattern.test(description.toLowerCase()))?.[0] ?? 'Other'
}
