'use client';

import { useState } from 'react';

export type ProvinceWithDistricts = { name: string; districts: string[] };

/**
 * The il and ilçe of an address. A new il empties the ilçe, so an ilçe of the
 * old one is never sent. A stored value the list does not know stays
 * selectable; the API judges the pair.
 */
export function ProvinceDistrictFields({
  provinces,
  city: storedCity,
  district: storedDistrict,
}: {
  provinces: ProvinceWithDistricts[];
  city: string;
  district: string;
}) {
  const [city, setCity] = useState(storedCity);
  const [district, setDistrict] = useState(storedDistrict);
  const names = provinces.map((province) => province.name);
  const districts = provinces.find((province) => province.name === city)?.districts ?? [];

  return (
    <>
      <label className="field field-6">
        <span>İl</span>
        <select
          name="city"
          required
          value={city}
          onChange={(event) => {
            setCity(event.target.value);
            setDistrict('');
          }}
        >
          {withStored(names, storedCity).map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <label className="field field-6">
        <span>İlçe</span>
        <select name="district" required value={district} onChange={(event) => setDistrict(event.target.value)}>
          <option value="">İlçe seçin</option>
          {(city === storedCity ? withStored(districts, storedDistrict) : districts).map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </label>
    </>
  );
}

function withStored(names: string[], stored: string): string[] {
  return stored === '' || names.includes(stored) ? names : [stored, ...names];
}
