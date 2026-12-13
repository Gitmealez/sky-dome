// Places: name the spot on Earth right below a satellite, and draw a small map on the dome floor.
// Built in (no map download). Covers everything a dish in the south-east US can see (satellites
// in your sky are always within ~1,600 km over the ground): the Southeast, the Bahamas, Cuba,
// the Caribbean, Mexico's Gulf coast and the seas between them.
//
// Row: [name, region, lat, lon, kind, major, radius_km]
//   kind: c city/town, i island, l lake, r land area, w water (sea names: only for "over the …")
//   major: 1 = labelled on the dome floor
//   radius: rough size, so "over Andros" works across the island and distances count from its edge

const P = [
  // Florida
  ["Miami", "Florida", 25.774, -80.194, "c", 0, 12], ["Fort Lauderdale", "Florida", 26.122, -80.137, "c", 0, 10],
  ["Boca Raton", "Florida", 26.358, -80.083, "c", 0, 8], ["West Palm Beach", "Florida", 26.715, -80.053, "c", 1, 10],
  ["Jupiter", "Florida", 26.934, -80.094, "c", 0, 6], ["Port St. Lucie", "Florida", 27.273, -80.358, "c", 0, 10],
  ["Vero Beach", "Florida", 27.638, -80.397, "c", 0, 6], ["Melbourne", "Florida", 28.083, -80.608, "c", 0, 8],
  ["Cape Canaveral", "Florida", 28.392, -80.604, "c", 1, 8], ["Titusville", "Florida", 28.612, -80.808, "c", 0, 6],
  ["Daytona Beach", "Florida", 29.211, -81.023, "c", 0, 8], ["St. Augustine", "Florida", 29.895, -81.315, "c", 0, 6],
  ["Jacksonville", "Florida", 30.332, -81.656, "c", 1, 15], ["Homestead", "Florida", 25.469, -80.477, "c", 0, 6],
  ["Key Largo", "Florida", 25.087, -80.447, "c", 0, 8], ["Islamorada", "Florida", 24.924, -80.628, "c", 0, 6],
  ["Marathon", "Florida", 24.714, -81.090, "c", 0, 6], ["Key West", "Florida", 24.555, -81.780, "c", 1, 5],
  ["Dry Tortugas", "Florida", 24.63, -82.87, "i", 0, 6], ["Naples", "Florida", 26.142, -81.795, "c", 1, 8],
  ["Fort Myers", "Florida", 26.640, -81.872, "c", 1, 12], ["Punta Gorda", "Florida", 26.930, -82.045, "c", 0, 6],
  ["Sarasota", "Florida", 27.336, -82.531, "c", 0, 10], ["St. Petersburg", "Florida", 27.771, -82.679, "c", 0, 10],
  ["Tampa", "Florida", 27.951, -82.457, "c", 1, 14], ["Clearwater", "Florida", 27.966, -82.800, "c", 0, 6],
  ["Lakeland", "Florida", 28.040, -81.950, "c", 0, 8], ["Orlando", "Florida", 28.538, -81.379, "c", 1, 16],
  ["Kissimmee", "Florida", 28.292, -81.408, "c", 0, 6], ["Sebring", "Florida", 27.496, -81.441, "c", 0, 6],
  ["Okeechobee", "Florida", 27.244, -80.830, "c", 0, 5], ["Clewiston", "Florida", 26.754, -80.934, "c", 0, 5],
  ["Immokalee", "Florida", 26.419, -81.417, "c", 0, 5], ["Belle Glade", "Florida", 26.684, -80.668, "c", 0, 5],
  ["Ocala", "Florida", 29.187, -82.140, "c", 0, 8], ["Gainesville", "Florida", 29.652, -82.325, "c", 0, 8],
  ["Crystal River", "Florida", 28.902, -82.593, "c", 0, 5], ["Cedar Key", "Florida", 29.138, -83.035, "c", 0, 4],
  ["Perry", "Florida", 30.117, -83.582, "c", 0, 5], ["Lake City", "Florida", 30.190, -82.639, "c", 0, 5],
  ["Tallahassee", "Florida", 30.438, -84.281, "c", 1, 10], ["Apalachicola", "Florida", 29.726, -84.983, "c", 0, 4],
  ["Panama City", "Florida", 30.159, -85.660, "c", 0, 8], ["Destin", "Florida", 30.394, -86.496, "c", 0, 5],
  ["Pensacola", "Florida", 30.421, -87.217, "c", 0, 10],
  ["Lake Okeechobee", "Florida", 26.95, -80.83, "l", 1, 28], ["the Everglades", "Florida", 25.65, -80.85, "r", 0, 35],
  ["Big Cypress Swamp", "Florida", 26.05, -81.25, "r", 0, 22],
  // Southeast US
  ["Savannah", "Georgia", 32.081, -81.091, "c", 0, 10], ["Brunswick", "Georgia", 31.150, -81.492, "c", 0, 6],
  ["Valdosta", "Georgia", 30.833, -83.280, "c", 0, 6], ["Waycross", "Georgia", 31.214, -82.354, "c", 0, 5],
  ["Albany", "Georgia", 31.578, -84.156, "c", 0, 6], ["Macon", "Georgia", 32.841, -83.632, "c", 0, 8],
  ["Augusta", "Georgia", 33.471, -81.975, "c", 0, 8], ["Columbus", "Georgia", 32.461, -84.988, "c", 0, 8],
  ["Atlanta", "Georgia", 33.749, -84.388, "c", 1, 20], ["Athens", "Georgia", 33.951, -83.357, "c", 0, 6],
  ["Charleston", "South Carolina", 32.777, -79.931, "c", 1, 10], ["Hilton Head Island", "South Carolina", 32.216, -80.752, "c", 0, 6],
  ["Columbia", "South Carolina", 34.000, -81.035, "c", 0, 10], ["Myrtle Beach", "South Carolina", 33.689, -78.887, "c", 0, 6],
  ["Greenville", "South Carolina", 34.853, -82.394, "c", 0, 8], ["Wilmington", "North Carolina", 34.226, -77.945, "c", 0, 8],
  ["Raleigh", "North Carolina", 35.780, -78.639, "c", 0, 12], ["Charlotte", "North Carolina", 35.227, -80.843, "c", 0, 14],
  ["Cape Hatteras", "North Carolina", 35.223, -75.533, "c", 0, 5], ["Asheville", "North Carolina", 35.595, -82.551, "c", 0, 6],
  ["Greensboro", "North Carolina", 36.073, -79.792, "c", 0, 8], ["Norfolk", "Virginia", 36.851, -76.286, "c", 0, 10],
  ["Richmond", "Virginia", 37.541, -77.436, "c", 0, 10], ["Roanoke", "Virginia", 37.271, -79.941, "c", 0, 6],
  ["Washington", "D.C.", 38.907, -77.037, "c", 0, 15], ["Baltimore", "Maryland", 39.290, -76.612, "c", 0, 10],
  ["Atlantic City", "New Jersey", 39.364, -74.423, "c", 0, 5], ["Philadelphia", "Pennsylvania", 39.953, -75.165, "c", 0, 14],
  ["Pittsburgh", "Pennsylvania", 40.441, -79.996, "c", 0, 10], ["New York", "New York", 40.713, -74.006, "c", 0, 20],
  ["Charleston", "West Virginia", 38.350, -81.633, "c", 0, 6], ["Louisville", "Kentucky", 38.253, -85.759, "c", 0, 12],
  ["Lexington", "Kentucky", 38.040, -84.504, "c", 0, 8], ["Cincinnati", "Ohio", 39.103, -84.512, "c", 0, 12],
  ["Columbus", "Ohio", 39.961, -82.999, "c", 0, 12], ["Indianapolis", "Indiana", 39.768, -86.158, "c", 0, 14],
  ["Chicago", "Illinois", 41.878, -87.630, "c", 0, 20], ["St. Louis", "Missouri", 38.627, -90.199, "c", 0, 12],
  ["Nashville", "Tennessee", 36.163, -86.781, "c", 0, 14], ["Chattanooga", "Tennessee", 35.046, -85.309, "c", 0, 8],
  ["Knoxville", "Tennessee", 35.961, -83.921, "c", 0, 8], ["Memphis", "Tennessee", 35.150, -90.049, "c", 0, 12],
  ["Mobile", "Alabama", 30.695, -88.040, "c", 0, 10], ["Dothan", "Alabama", 31.223, -85.390, "c", 0, 6],
  ["Montgomery", "Alabama", 32.377, -86.300, "c", 0, 8], ["Birmingham", "Alabama", 33.519, -86.810, "c", 0, 12],
  ["Huntsville", "Alabama", 34.730, -86.586, "c", 0, 8], ["Gulfport", "Mississippi", 30.367, -89.093, "c", 0, 8],
  ["Hattiesburg", "Mississippi", 31.327, -89.290, "c", 0, 6], ["Jackson", "Mississippi", 32.299, -90.185, "c", 0, 10],
  ["New Orleans", "Louisiana", 29.951, -90.072, "c", 1, 14], ["Lake Pontchartrain", "Louisiana", 30.19, -90.10, "l", 0, 20],
  ["Baton Rouge", "Louisiana", 30.451, -91.187, "c", 0, 10], ["Houma", "Louisiana", 29.596, -90.719, "c", 0, 6],
  ["Venice", "Louisiana", 29.277, -89.354, "c", 0, 4], ["Lafayette", "Louisiana", 30.224, -92.020, "c", 0, 8],
  ["Lake Charles", "Louisiana", 30.227, -93.217, "c", 0, 8], ["Shreveport", "Louisiana", 32.525, -93.750, "c", 0, 10],
  ["Little Rock", "Arkansas", 34.746, -92.290, "c", 0, 10], ["Beaumont", "Texas", 30.080, -94.127, "c", 0, 8],
  ["Houston", "Texas", 29.760, -95.370, "c", 0, 25], ["Galveston", "Texas", 29.301, -94.798, "c", 0, 6],
  ["Corpus Christi", "Texas", 27.801, -97.396, "c", 0, 10], ["Brownsville", "Texas", 25.901, -97.497, "c", 0, 8],
  ["San Antonio", "Texas", 29.424, -98.494, "c", 0, 18], ["Austin", "Texas", 30.267, -97.743, "c", 0, 15],
  ["Dallas", "Texas", 32.777, -96.797, "c", 0, 20], ["Bermuda", "", 32.30, -64.78, "i", 0, 12],
  // Bahamas, Turks and Caicos
  ["Nassau", "Bahamas", 25.048, -77.355, "c", 1, 12], ["Freeport", "Bahamas", 26.533, -78.697, "c", 1, 8],
  ["Grand Bahama", "Bahamas", 26.62, -78.30, "i", 0, 40], ["Bimini", "Bahamas", 25.727, -79.297, "i", 1, 8],
  ["the Berry Islands", "Bahamas", 25.60, -77.80, "i", 0, 18], ["Andros", "Bahamas", 24.45, -77.95, "i", 1, 55],
  ["Abaco", "Bahamas", 26.40, -77.15, "i", 1, 40], ["Marsh Harbour", "Bahamas", 26.541, -77.064, "c", 0, 4],
  ["Eleuthera", "Bahamas", 25.15, -76.20, "i", 1, 40], ["Exuma", "Bahamas", 23.60, -75.95, "i", 1, 40],
  ["Cat Island", "Bahamas", 24.40, -75.55, "i", 0, 28], ["Long Island", "Bahamas", 23.25, -75.10, "i", 0, 38],
  ["San Salvador", "Bahamas", 24.05, -74.48, "i", 0, 9], ["Crooked Island", "Bahamas", 22.75, -74.20, "i", 0, 22],
  ["Acklins", "Bahamas", 22.40, -73.97, "i", 0, 28], ["Mayaguana", "Bahamas", 22.38, -73.00, "i", 0, 18],
  ["Great Inagua", "Bahamas", 21.05, -73.30, "i", 0, 32], ["Ragged Island", "Bahamas", 22.20, -75.73, "i", 0, 12],
  ["Providenciales", "Turks and Caicos", 21.774, -72.265, "i", 0, 14], ["Grand Turk", "Turks and Caicos", 21.468, -71.139, "i", 0, 6],
  // Cuba
  ["Havana", "Cuba", 23.113, -82.366, "c", 1, 15], ["Pinar del Río", "Cuba", 22.417, -83.698, "c", 0, 8],
  ["Cabo San Antonio", "Cuba", 21.866, -84.950, "c", 0, 5], ["Matanzas", "Cuba", 23.041, -81.578, "c", 0, 8],
  ["Varadero", "Cuba", 23.154, -81.251, "c", 1, 8], ["Cienfuegos", "Cuba", 22.146, -80.436, "c", 0, 8],
  ["Santa Clara", "Cuba", 22.406, -79.965, "c", 1, 8], ["Trinidad", "Cuba", 21.802, -79.984, "c", 0, 5],
  ["Sancti Spíritus", "Cuba", 21.930, -79.442, "c", 0, 6], ["Ciego de Ávila", "Cuba", 21.840, -78.762, "c", 0, 6],
  ["Morón", "Cuba", 22.110, -78.627, "c", 0, 5], ["Cayo Coco", "Cuba", 22.51, -78.40, "i", 0, 14],
  ["Cayo Santa María", "Cuba", 22.66, -79.00, "i", 0, 9], ["Camagüey", "Cuba", 21.381, -77.917, "c", 1, 10],
  ["Nuevitas", "Cuba", 21.545, -77.264, "c", 0, 5], ["Las Tunas", "Cuba", 20.962, -76.951, "c", 0, 6],
  ["Holguín", "Cuba", 20.887, -76.263, "c", 0, 8], ["Bayamo", "Cuba", 20.379, -76.643, "c", 0, 6],
  ["Manzanillo", "Cuba", 20.344, -77.117, "c", 0, 5], ["Santiago de Cuba", "Cuba", 20.024, -75.821, "c", 1, 10],
  ["Guantánamo", "Cuba", 20.144, -75.209, "c", 0, 6], ["Baracoa", "Cuba", 20.347, -74.496, "c", 0, 5],
  ["Isla de la Juventud", "Cuba", 21.70, -82.85, "i", 0, 28], ["Jardines de la Reina", "Cuba", 20.80, -78.90, "i", 0, 25],
  ["the Zapata Swamp", "Cuba", 22.30, -81.20, "r", 0, 28],
  // Caribbean
  ["Grand Cayman", "Cayman Islands", 19.32, -81.25, "i", 1, 18], ["Cayman Brac", "Cayman Islands", 19.71, -79.82, "i", 0, 10],
  ["Kingston", "Jamaica", 17.997, -76.794, "c", 1, 12], ["Montego Bay", "Jamaica", 18.471, -77.919, "c", 0, 8],
  ["Negril", "Jamaica", 18.268, -78.348, "c", 0, 5], ["Ocho Rios", "Jamaica", 18.408, -77.104, "c", 0, 5],
  ["Mandeville", "Jamaica", 18.042, -77.507, "c", 0, 6], ["Port-au-Prince", "Haiti", 18.594, -72.307, "c", 0, 12],
  ["Cap-Haïtien", "Haiti", 19.760, -72.198, "c", 0, 6], ["Jérémie", "Haiti", 18.650, -74.116, "c", 0, 5],
  ["Les Cayes", "Haiti", 18.193, -73.746, "c", 0, 5], ["Gonaïves", "Haiti", 19.447, -72.689, "c", 0, 5],
  ["Santo Domingo", "Dominican Republic", 18.486, -69.931, "c", 0, 14], ["Santiago", "Dominican Republic", 19.451, -70.697, "c", 0, 8],
  ["Puerto Plata", "Dominican Republic", 19.794, -70.691, "c", 0, 5], ["Punta Cana", "Dominican Republic", 18.582, -68.405, "c", 0, 6],
  ["Barahona", "Dominican Republic", 18.208, -71.101, "c", 0, 5], ["San Juan", "Puerto Rico", 18.466, -66.106, "c", 0, 12],
  ["Mayagüez", "Puerto Rico", 18.201, -67.140, "c", 0, 6], ["Ponce", "Puerto Rico", 18.011, -66.614, "c", 0, 6],
  ["Aruba", "", 12.52, -69.97, "i", 0, 14], ["Curaçao", "", 12.17, -68.99, "i", 0, 20],
  // Mexico and Central America
  ["Cancún", "Mexico", 21.161, -86.851, "c", 1, 10], ["Cozumel", "Mexico", 20.423, -86.922, "i", 0, 16],
  ["Isla Holbox", "Mexico", 21.52, -87.38, "i", 0, 8], ["Playa del Carmen", "Mexico", 20.629, -87.073, "c", 0, 5],
  ["Tulum", "Mexico", 20.211, -87.465, "c", 0, 5], ["Chetumal", "Mexico", 18.500, -88.296, "c", 0, 6],
  ["Valladolid", "Mexico", 20.690, -88.202, "c", 0, 5], ["Mérida", "Mexico", 20.967, -89.624, "c", 1, 12],
  ["Progreso", "Mexico", 21.282, -89.664, "c", 0, 4], ["Celestún", "Mexico", 20.859, -90.399, "c", 0, 4],
  ["Campeche", "Mexico", 19.845, -90.524, "c", 0, 8], ["Ciudad del Carmen", "Mexico", 18.649, -91.822, "c", 0, 6],
  ["Villahermosa", "Mexico", 17.989, -92.947, "c", 0, 10], ["Coatzacoalcos", "Mexico", 18.134, -94.459, "c", 0, 6],
  ["Veracruz", "Mexico", 19.173, -96.134, "c", 0, 10], ["Tampico", "Mexico", 22.233, -97.861, "c", 0, 8],
  ["Ciudad Victoria", "Mexico", 23.736, -99.146, "c", 0, 6], ["Matamoros", "Mexico", 25.869, -97.502, "c", 0, 8],
  ["Monterrey", "Mexico", 25.686, -100.316, "c", 0, 18], ["Mexico City", "Mexico", 19.433, -99.133, "c", 0, 25],
  ["Belize City", "Belize", 17.499, -88.198, "c", 0, 6], ["Belmopan", "Belize", 17.251, -88.759, "c", 0, 4],
  ["Ambergris Caye", "Belize", 17.92, -87.96, "i", 0, 10], ["Flores", "Guatemala", 16.930, -89.892, "c", 0, 5],
  ["Guatemala City", "Guatemala", 14.634, -90.507, "c", 0, 14], ["Puerto Barrios", "Guatemala", 15.727, -88.596, "c", 0, 5],
  ["Roatán", "Honduras", 16.33, -86.52, "i", 0, 18], ["La Ceiba", "Honduras", 15.759, -86.783, "c", 0, 6],
  ["San Pedro Sula", "Honduras", 15.505, -88.025, "c", 0, 10], ["Tegucigalpa", "Honduras", 14.072, -87.192, "c", 0, 10],
  ["Trujillo", "Honduras", 15.917, -85.954, "c", 0, 4], ["Puerto Lempira", "Honduras", 15.267, -83.776, "c", 0, 4],
  ["Puerto Cabezas", "Nicaragua", 14.035, -83.389, "c", 0, 5], ["Bluefields", "Nicaragua", 12.014, -83.764, "c", 0, 5],
  ["Managua", "Nicaragua", 12.114, -86.236, "c", 0, 12], ["the Corn Islands", "Nicaragua", 12.17, -83.04, "i", 0, 6],
  ["San Andrés", "Colombia", 12.58, -81.70, "i", 0, 7], ["Providencia", "Colombia", 13.35, -81.37, "i", 0, 5],
  ["Cartagena", "Colombia", 10.391, -75.479, "c", 0, 10], ["Barranquilla", "Colombia", 10.964, -74.796, "c", 0, 10],
  ["Santa Marta", "Colombia", 11.241, -74.205, "c", 0, 6], ["Limón", "Costa Rica", 9.990, -83.031, "c", 0, 5],
  ["San José", "Costa Rica", 9.928, -84.091, "c", 0, 10], ["Bocas del Toro", "Panama", 9.34, -82.24, "i", 0, 8],
  ["Colón", "Panama", 9.359, -79.901, "c", 0, 6], ["Panama City", "Panama", 8.983, -79.517, "c", 0, 12],
  // Water (named only when it's the nearest thing; positions are well offshore)
  ["Straits of Florida", "", 24.25, -81.00, "w", 1], ["Straits of Florida", "", 23.80, -82.15, "w", 0],
  ["Straits of Florida", "", 24.60, -79.80, "w", 0], ["Straits of Florida", "", 25.40, -79.70, "w", 0],
  ["Florida Bay", "", 25.05, -80.75, "w", 0], ["Cay Sal Bank", "", 23.90, -80.30, "w", 0],
  ["Atlantic Ocean", "", 28.30, -78.30, "w", 1], ["Atlantic Ocean", "", 27.30, -79.60, "w", 0],
  ["Atlantic Ocean", "", 29.00, -79.80, "w", 0], ["Atlantic Ocean", "", 30.50, -80.20, "w", 0],
  ["Atlantic Ocean", "", 31.80, -79.80, "w", 0], ["Atlantic Ocean", "", 33.00, -78.00, "w", 0],
  ["Atlantic Ocean", "", 34.50, -75.50, "w", 0], ["Atlantic Ocean", "", 36.50, -74.50, "w", 0],
  ["Atlantic Ocean", "", 38.50, -73.50, "w", 0], ["Atlantic Ocean", "", 40.00, -72.00, "w", 0],
  ["Atlantic Ocean", "", 28.50, -77.00, "w", 0], ["Atlantic Ocean", "", 30.00, -76.00, "w", 0],
  ["Atlantic Ocean", "", 32.00, -74.00, "w", 0], ["Atlantic Ocean", "", 26.50, -75.50, "w", 0],
  ["Atlantic Ocean", "", 24.50, -73.00, "w", 0], ["Atlantic Ocean", "", 22.50, -70.50, "w", 0],
  ["Atlantic Ocean", "", 20.80, -68.00, "w", 0], ["Atlantic Ocean", "", 25.00, -69.00, "w", 0],
  ["Atlantic Ocean", "", 29.00, -70.00, "w", 0], ["Atlantic Ocean", "", 34.00, -68.00, "w", 0],
  ["Atlantic Ocean", "", 20.50, -64.00, "w", 0],
  ["Northwest Providence Channel", "", 26.10, -78.30, "w", 0], ["Tongue of the Ocean", "", 24.00, -77.30, "w", 0],
  ["Great Bahama Bank", "", 24.40, -78.90, "w", 0], ["Great Bahama Bank", "", 23.20, -77.60, "w", 0],
  ["Gulf of Mexico", "", 26.00, -85.50, "w", 1], ["Gulf of Mexico", "", 25.30, -82.60, "w", 0],
  ["Gulf of Mexico", "", 26.50, -82.80, "w", 0], ["Gulf of Mexico", "", 27.60, -83.40, "w", 0],
  ["Gulf of Mexico", "", 28.80, -83.60, "w", 0], ["Gulf of Mexico", "", 29.00, -85.50, "w", 0],
  ["Gulf of Mexico", "", 29.80, -87.00, "w", 0], ["Gulf of Mexico", "", 29.30, -88.20, "w", 0],
  ["Gulf of Mexico", "", 28.60, -90.50, "w", 0], ["Gulf of Mexico", "", 28.80, -92.50, "w", 0],
  ["Gulf of Mexico", "", 28.60, -94.50, "w", 0], ["Gulf of Mexico", "", 27.50, -96.50, "w", 0],
  ["Gulf of Mexico", "", 25.50, -96.50, "w", 0], ["Gulf of Mexico", "", 26.00, -87.00, "w", 0],
  ["Gulf of Mexico", "", 24.50, -85.00, "w", 0], ["Gulf of Mexico", "", 25.00, -89.50, "w", 0],
  ["Gulf of Mexico", "", 26.50, -91.50, "w", 0], ["Gulf of Mexico", "", 24.00, -92.50, "w", 0],
  ["Gulf of Mexico", "", 27.50, -88.00, "w", 0], ["Gulf of Mexico", "", 23.00, -89.00, "w", 0],
  ["Gulf of Mexico", "", 23.50, -86.50, "w", 0],
  ["Bay of Campeche", "", 20.00, -94.00, "w", 0], ["Bay of Campeche", "", 19.60, -92.80, "w", 0],
  ["Bay of Campeche", "", 21.00, -95.50, "w", 0], ["Yucatán Channel", "", 21.40, -85.80, "w", 0],
  ["Caribbean Sea", "", 19.50, -80.00, "w", 1], ["Caribbean Sea", "", 20.30, -80.50, "w", 0],
  ["Caribbean Sea", "", 19.20, -83.50, "w", 0], ["Caribbean Sea", "", 20.00, -83.80, "w", 0],
  ["Caribbean Sea", "", 18.50, -80.50, "w", 0], ["Caribbean Sea", "", 17.00, -82.00, "w", 0],
  ["Caribbean Sea", "", 16.50, -79.50, "w", 0], ["Caribbean Sea", "", 15.00, -80.00, "w", 0],
  ["Caribbean Sea", "", 17.50, -85.00, "w", 0], ["Caribbean Sea", "", 19.00, -86.00, "w", 0],
  ["Caribbean Sea", "", 17.00, -85.50, "w", 0], ["Caribbean Sea", "", 15.50, -82.00, "w", 0],
  ["Caribbean Sea", "", 13.00, -80.00, "w", 0], ["Caribbean Sea", "", 12.50, -77.00, "w", 0],
  ["Caribbean Sea", "", 14.00, -75.00, "w", 0], ["Caribbean Sea", "", 16.00, -74.00, "w", 0],
  ["Caribbean Sea", "", 17.00, -76.00, "w", 0], ["Caribbean Sea", "", 19.40, -77.50, "w", 0],
  ["Caribbean Sea", "", 16.00, -70.00, "w", 0], ["Caribbean Sea", "", 14.50, -67.50, "w", 0],
];

export const PLACES = P.map(([name, region, lat, lon, kind, major, radius]) =>
  ({ name, region, lat, lon, kind, major: !!major, radius: radius ?? 0 }));

const D = Math.PI / 180, RE = 6371;
const DIRS = ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"];

/** Great-circle distance (km) and initial bearing (deg from north) from point 1 to point 2. */
export function bearingKm(lat1, lon1, lat2, lon2) {
  const p1 = lat1 * D, p2 = lat2 * D, dl = (lon2 - lon1) * D;
  const h = Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  const km = 2 * RE * Math.asin(Math.min(1, Math.sqrt(h)));
  const az = Math.atan2(Math.sin(dl) * Math.cos(p2), Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl)) / D;
  return { km, az: (az + 360) % 360 };
}

/** Where on the dome floor a ground point at this distance sits, as a fraction of the dome radius:
 *  straight below where a ~550 km Starlink over that point would appear in the sky. So a satellite's
 *  drop line lands right under it, and nearby places get room while far ones crowd the rim. */
export function floorFrac(km, altKm = 550) {
  const th = km / RE, el = Math.atan2(Math.cos(th) - RE / (RE + altKm), Math.sin(th));
  return Math.max(0, Math.cos(el));
}

/** When labels collide, the higher one stays: cities first, then islands, then lakes; sea names last. */
export function labelPriority(p) {
  return p.kind === "w" ? -1 : p.kind === "c" ? 20 + p.radius : p.kind === "i" ? 8 + p.radius * 0.3 : 8;
}

function placeName(p) { return p.region ? `${p.name}, ${p.region}` : p.name; }
function roundKm(km) { return km < 100 ? Math.max(5, Math.round(km / 5) * 5) : Math.round(km / 10) * 10; }

/** Plain words for the spot right below a satellite, e.g. "over Andros, Bahamas" or
 *  "over the Gulf of Mexico, about 180 km west of Naples, Florida". */
export function groundName(lat, lon) {
  if (lat == null || lon == null) return null;
  let land = null, dLand = Infinity, landDir = 0, water = null, dWater = Infinity, big = null, dBig = Infinity, bigDir = 0;
  for (const p of PLACES) {
    const { km, az } = bearingKm(p.lat, p.lon, lat, lon);
    if (p.kind === "w") { if (km < dWater) { dWater = km; water = p; } continue; }
    const edge = Math.max(0, km - p.radius);           // distance from its edge, not its centre
    if (edge < dLand) { dLand = edge; land = p; landDir = az; }
    if (p.major && edge < dBig) { dBig = edge; big = p; bigDir = az; }
  }
  if (!land) return null;
  const centre = dLand + land.radius;
  if (dLand > 150 && big && dBig < dLand * 1.4) { land = big; dLand = dBig; landDir = bigDir; }   // far out: a place you know
  if (dLand === 0) return `over ${placeName(land)}`;
  if (dLand > 1800) return "far from any place this map knows";
  const rel = `about ${roundKm(dLand)} km ${DIRS[Math.round(landDir / 45) % 8]} of ${placeName(land)}`;
  return water && dLand > 40 && dWater < centre ? `over the ${water.name}, ${rel}` : rel;
}
